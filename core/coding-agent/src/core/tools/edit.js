import { constants } from "fs";
import { Type } from "typebox";
import { splitBom } from "../../utils/text.js";
import { getExperimentalToolSampling } from "../experimental.js";
import { applyEditsWithOriginalLineEndings, decodeEditText, generateDiffString, generateUnifiedPatch, normalizeToLF, } from "./edit-diff.js";
import { withFileMutationQueue } from "./file-mutation-queue.js";
import { withNativeFileMutation } from "./native-file-mutation.js";
import { resolveToCwd } from "./path-utils.js";
import { missingPathHint, withHint } from "./path-hints.js";
import { editRenderers } from "./renderers/edit.js";
import { wrapToolDefinition } from "./tool-definition-wrapper.js";
import { documentMutationEvidence } from "../guardian/guardian-prose.js";
const replaceEditSchema = Type.Object({
    oldText: Type.String({
        description: "Exact text to replace: unique in the original file and not overlapping another entry.",
    }),
    newText: Type.String(),
}, {});
const editSchema = Type.Object({
    expectedHash: Type.Optional(Type.String({ description: "Content hash from the previous edit; a mismatch rejects the write." })),
    path: Type.String({ description: "Relative or absolute." }),
    edits: Type.Array(replaceEditSchema, {
        description: "Each entry is matched against the original file, not against the result of earlier entries. Merge changes to the same or nearby lines into one entry.",
    }),
}, {});
export const editToolSystemPromptContribution = {
    snippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
    guidelines: [
        "Use edit for precise changes, with every change to one file in a single call as separate edits[] entries.",
        "Each edits[].oldText must match the original file exactly (not the file after earlier entries), stay as small as is still unique, and never overlap another entry; merge nearby changes into one.",
    ],
};
function isSingleEditInput(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    const edit = value;
    return typeof edit.oldText === "string" && typeof edit.newText === "string";
}
function prepareEditArguments(input) {
    if (!input || typeof input !== "object") {
        return input;
    }
    let args = input;
    // Some models (Opus 4.6, GLM-5.1) send edits as a JSON string instead of an array.
    // Others send a single edit object instead of a one-element edits array.
    if (typeof args.edits === "string") {
        try {
            const parsed = JSON.parse(args.edits);
            if (Array.isArray(parsed)) {
                args = { ...args, edits: parsed };
            }
            else if (isSingleEditInput(parsed)) {
                args = { ...args, edits: [parsed] };
            }
        }
        catch { }
    }
    else if (isSingleEditInput(args.edits)) {
        args = { ...args, edits: [args.edits] };
    }
    const legacy = args;
    if (typeof legacy.oldText !== "string" || typeof legacy.newText !== "string") {
        return args;
    }
    const edits = Array.isArray(legacy.edits) ? [...legacy.edits] : [];
    edits.push({ oldText: legacy.oldText, newText: legacy.newText });
    const { oldText: _oldText, newText: _newText, ...rest } = legacy;
    return { ...rest, edits };
}
function validateEditInput(input) {
    if (!input || typeof input !== "object" || !Array.isArray(input.edits) || input.edits.length === 0) {
        throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
    }
    return { path: input.path, edits: input.edits };
}
export function createEditToolDefinition(cwd, options) {
    const ops = options?.operations;
    return {
        name: "edit",
        label: "edit",
        description: "Edit one file by exact text replacement. Keep each oldText as small as is still unique; do not include large unchanged regions to connect distant changes.",
        promptSnippet: editToolSystemPromptContribution.snippet,
        promptGuidelines: [...editToolSystemPromptContribution.guidelines],
        parameters: editSchema,
        constrainedSampling: getExperimentalToolSampling(),
        renderShell: "self",
        prepareArguments: prepareEditArguments,
        async execute(_toolCallId, input, signal, _onUpdate, ctx) {
            const { path, edits } = validateEditInput(input);
            const absolutePath = resolveToCwd(__piMutationPath(path), ctx?.cwd || cwd);
            return withFileMutationQueue(absolutePath, async () => {
                // Do not reject from an abort event listener here: that would release the
                // mutation queue while an in-flight filesystem operation may still finish.
                // Check cancellation before committing the write, then keep its receipt.
                const throwIfAborted = () => {
                    if (signal?.aborted)
                        throw new Error("Operation aborted");
                };
                throwIfAborted();
                const accessError = error => {
                    throwIfAborted();
                    const errorMessage = error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
                    const missing = error?.code === "ENOENT" || error?.code === "ENOTDIR";
                    return new Error(withHint(`Could not edit file: ${path}. ${errorMessage}.`, missing && !ops ? missingPathHint(path, absolutePath, ctx?.cwd || cwd) : ""));
                };
                const apply = async (buffer, commit) => {
                    throwIfAborted();
                    const rawContent = decodeEditText(buffer);
                    // Strip BOM before matching. The model will not include an invisible BOM in oldText.
                    const { bom, text: content } = splitBom(rawContent);
                    const normalizedContent = normalizeToLF(content);
                    const beforeHash = __piContentHash(normalizedContent);
                    if (typeof input.expectedHash === "string" && input.expectedHash && input.expectedHash !== beforeHash) {
                        throw new Error(`Edits rejected: ${path} changed since it was last read (optimistic-concurrency conflict; expected hash ${input.expectedHash}, current ${beforeHash}). No file was changed. ${__piEditConflictHelp(normalizedContent, edits)}`);
                    }
                    let result;
                    try { result = applyEditsWithOriginalLineEndings(content, normalizedContent, edits, path); }
                    catch (error) { throw new Error(`${error.message}\nNo file was changed. Current content hash: ${beforeHash}. ${__piEditConflictHelp(normalizedContent, edits)}`, { cause: error }); }
                    const { baseContent, newContent, writeContent } = result;
                    const afterHash = __piContentHash(newContent);
                    throwIfAborted();
                    const finalContent = bom + writeContent;
                    await commit(finalContent);
                    const diffResult = generateDiffString(baseContent, newContent);
                    const patch = generateUnifiedPatch(path, baseContent, newContent);
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Successfully replaced ${edits.length} block(s) in ${path} (hash ${afterHash}).`,
                            },
                        ],
                        details: { diff: diffResult.diff, patch, optimisticConcurrency: { before: beforeHash, after: afterHash }, firstChangedLine: diffResult.firstChangedLine, documentMutation: documentMutationEvidence(absolutePath, rawContent, finalContent) },
                    };
                };
                if (ops) {
                    try { await ops.access(absolutePath); }
                    catch (error) { throw accessError(error); }
                    throwIfAborted();
                    return apply(await ops.readFile(absolutePath), content => ops.writeFile(absolutePath, content));
                }
                let opened = false;
                try {
                    return await withNativeFileMutation(absolutePath, constants.O_RDWR, async (file, commit) => {
                        opened = true;
                        throwIfAborted();
                        return apply(await file.readFile({ signal }), commit);
                    }, throwIfAborted);
                }
                catch (error) {
                    if (!opened && (error?.code === "ENOENT" || error?.code === "ENOTDIR" || error?.code === "EACCES" || error?.code === "EPERM")) {
                        throw accessError(error);
                    }
                    throw error;
                }
            }, signal);
        },
        ...editRenderers,
    };
}
export function createEditTool(cwd, options) {
    return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
function __piMutationPath(raw) { /* PI_MUTATION_PATH_BOUNDARY */
  if (typeof raw !== "string" || !raw.trim() || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(raw))
    throw new Error("Blocked: invalid filesystem path. Pass a nonempty single-line path without control characters. No file was changed.");
  return raw;
}


export function __piContentHash(text){ /* PI_EDIT_OPTIMISTIC_CONCURRENCY:hash */
  let h1=-2128831035,h2=16777619,h3=-1657305572;
  const length=text.length;
  for(let i=0;i<length;i++){const code=text.charCodeAt(i);
    h1=Math.imul(h1^code,16777619);
    h2=Math.imul(h2+code,-1244947197);
    h3=Math.imul(h3^((h1>>>7)^(code<<3)),-1028477379);}
  return (h1>>>0).toString(16).padStart(8,'0')+(h2>>>0).toString(16).padStart(8,'0')+(h3>>>0).toString(16).padStart(8,'0');
}
function __piEditConflictHelp(normalizedContent,edits){ /* PI_EDIT_OPTIMISTIC_CONCURRENCY:conflict */
  try{
    const regions=[];const lines=normalizedContent.split(String.fromCharCode(10));
    const trimmedLines=lines.map(function(l){return l.trim();});
    const tokensOf=function(s){return s.match(/[A-Za-z_]\w{2,}|\d+/g)||[];};
    for(let i=0;i<Math.min(edits.length,4);i++){
      const oldText=typeof edits[i].oldText==='string'?edits[i].oldText:'';
      const oldLines=oldText.split(String.fromCharCode(10)).map(function(l){return l.trim();}).filter(function(l){return l.length>=4;});
      const firstLines=oldLines.filter(function(line){return line.length>=12;});
      const anchor=(firstLines[0]||oldText).trim();
      const probe=anchor.length>24?anchor.slice(0,24):anchor;
      let idx=probe?normalizedContent.indexOf(probe):-1;
      let line=0;
      if(idx!==-1){
        line=1;for(let j=0;j<idx;j++)if(normalizedContent.charCodeAt(j)===10)line++;
      } else if(oldLines.length>0){
        // Fallback when line 1 itself diverged: score every line by exact/substring/token overlap.
        const targetToks=new Set(oldLines.flatMap(tokensOf));
        let bestIdx=-1,bestScore=0;
        for(let li=0;li<trimmedLines.length;li++){
          const cur=trimmedLines[li];if(!cur)continue;
          let score=0;
          for(let ti=0;ti<oldLines.length;ti++){
            const tl=oldLines[ti];
            if(cur===tl){score+=10+Math.min(20,tl.length/4);if(ti+1<oldLines.length&&trimmedLines[li+1]===oldLines[ti+1])score+=12;if(ti>0&&trimmedLines[li-1]===oldLines[ti-1])score+=12;break;}
            if(tl.length>=10&&(cur.includes(tl)||(cur.length>=10&&tl.includes(cur)))){score+=6;}
          }
          if(score===0&&targetToks.size>0){
            let hits=0;for(const tok of tokensOf(cur))if(targetToks.has(tok))hits++;
            if(hits>=2)score+=hits*1.5;
          }
          if(score>bestScore){bestScore=score;bestIdx=li;}
        }
        if(bestIdx>=0&&bestScore>=3)line=bestIdx+1;
      }
      if(!line){regions.push({edit:i,anchorFound:false,hint:'Anchor not present in the current file; re-read the target region.'});continue;}
      const start=Math.max(0,line-7),end=Math.min(lines.length,line+7);
      const refreshed=[];for(let k=start;k<end;k++){const text=lines[k]||'';refreshed.push((k+1)+': '+(text.length>160?text.slice(0,160)+'…':text));}
      regions.push({edit:i,anchorFound:true,line:line,refreshed:refreshed});
    }
    return '[Refreshed current region(s) for retry: '+JSON.stringify(regions)+']';
  }catch(error){return '[Refreshed current region unavailable; read the file before retrying.]';}
}

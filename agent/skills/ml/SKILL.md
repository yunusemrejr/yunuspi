---
name: ml
description: "Machine-learning experiments and training: where to run them (remote GPUs on Kaggle through kaggle-run, a Colab notebook handed to the user, small CPU runs here), the experiment loop (baseline first, one change per run, seeds, logged config, held-out evaluation), datasets and leakage, LLM fine-tuning (LoRA, QLoRA, DPO), RAG retrieval metrics, serving and quantization."
---

# ML experiments

An experiment is worth running when its result can change a decision. Write the question and the metric that answers it before any code: "does label smoothing raise macro-F1 on the held-out split by more than run-to-run noise?"

## Where it runs

Read the machine first (`nproc`, `free -g`, `nvidia-smi`). On a laptop without a GPU, anything beyond a small CPU model or a smoke test goes remote.

| Need | Place |
| --- | --- |
| Smoke test, tabular model, small CPU training | Here, on a sample, capped in time and memory |
| GPU or TPU training, fine-tuning, a competition notebook | Kaggle kernel through `scripts/kaggle-run.mjs` |
| The user wants to work in Colab themselves | Hand them an "Open in Colab" link to a notebook in their repository |

### Kaggle

Install once: `uv tool install kaggle --with six` (2.2.5 crashes without `six`). Signing in is the user's step: they run `kaggle auth login`, or set `KAGGLE_API_TOKEN` from kaggle.com/settings/api. Never read, print or copy the token.

```bash
node <this skill>/scripts/kaggle-run.mjs doctor          # CLI, credentials, quota
node <this skill>/scripts/kaggle-run.mjs init job/ --code train.py --accelerator NvidiaTeslaT4 --dataset owner/slug
node <this skill>/scripts/kaggle-run.mjs run job/ --timeout-min 90 --out results/   # push, wait, fetch
```

- `init` uses the CPU unless `--accelerator` is given. After a local timeout (exit 3) the kernel keeps running: `wait <owner/slug>` and `fetch <owner/slug>` pick it up again.
- Start `run` with `bg_run` and wait for its completion notice; never poll the status turn by turn.
- Accelerators: `NvidiaTeslaT4` (T4 ×2), `NvidiaL4`, `NvidiaTeslaA100`, `TpuV5E8`, `TpuV6E8`. GPU hours are a weekly quota: `kaggle quota` shows what is left, so read it before a long run.
- Inputs come from attached sources (`/kaggle/input/<slug>`), outputs go to `/kaggle/working`. Internet is off unless `--internet`; pin package versions when it is on.
- Kernels are private by default; publishing one or submitting to a competition (`kaggle competitions submit`) is an outward action that needs the user's go-ahead.
- First push a two-minute version (tiny subset, one epoch) to prove the paths, the data and the output files, then the real run.

### Colab

There is no supported headless route for free Colab, and driving its page with automation breaks its terms. Put the notebook in the user's repository and give them `https://colab.research.google.com/github/<owner>/<repo>/blob/<branch>/<path>.ipynb`, with the runtime type it needs and the cells to run. Results come back as files they download or commit.

## The experiment loop

1. **Baseline first:** the simplest reasonable model (majority class, linear model, the existing system), on the final evaluation, before anything clever.
2. **One change per run,** against that baseline. Keep a run table: id, commit, config, seed, data version, metric, wall time, cost. A result that is not in the table did not happen.
3. **Noise before claims:** run the baseline with 3 seeds. A difference smaller than the seed spread is not a finding.
4. **Fix seeds and versions:** library versions, data snapshot and seed are part of the config, written to the output folder with the metrics.
5. **Stop rules:** decide the budget (runs, GPU hours) up front; stop a direction after two runs that do not beat the baseline.

## Data and evaluation

- Split before anything else, by the unit that must not leak (user, patient, document, time). Fit scalers, encoders, vocabularies and feature selection on train only. Time series: train on the past, test on the future.
- Look for duplicates and near-duplicates across splits, and for features that encode the label (IDs, timestamps, post-outcome fields).
- The metric fits the decision: macro-F1 or PR-AUC for imbalance, calibration (reliability, Brier) when scores become probabilities, latency and memory when it ships. Report confidence intervals or the seed spread, not one number.
- Read the errors: 20 wrong predictions tell more than a second decimal of accuracy.

## LLM fine-tuning and RAG

- Check the installed trainer and PEFT versions and their argument names before writing a config. Inspect a rendered training example with its label mask: prompt tokens masked, answer tokens trained.
- Try prompting and retrieval first; then LoRA or QLoRA. Compare against the base model on a held-out set the training data never touched, and watch for contamination from public benchmarks.
- RAG: measure retrieval (recall@k against labelled passages) apart from answer quality, keep source versions and access rules, and let the system abstain when nothing relevant was found.
- Quantization and serving: measure quality loss on your evaluation set, plus memory and p95 latency, at the batch size it will really see.

## Reporting

Lead with the answer to the question, then the run table, the metric with its spread, the baseline it beat, and what is not yet shown. Never swap a model or a metric silently between runs.

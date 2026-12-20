import { detectSupportedImageMimeType as sniffImage, withRegularReadFile } from "@yunuspi/agent-core/node";
export const IMAGE_TYPE_SNIFF_BYTES = 4100;
export function detectSupportedImageMimeType(buffer) {
    return sniffImage(buffer) ?? null;
}
export async function detectSupportedImageMimeTypeFromFile(filePath) {
    return withRegularReadFile(filePath, undefined, async file => {
        const buffer = Buffer.alloc(IMAGE_TYPE_SNIFF_BYTES);
        const { bytesRead } = await file.read(buffer, 0, IMAGE_TYPE_SNIFF_BYTES, 0);
        return detectSupportedImageMimeType(buffer.subarray(0, bytesRead));
    });
}

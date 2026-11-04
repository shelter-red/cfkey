const MAX_QR_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_QR_IMAGE_DIMENSION = 2048;

function imageSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_QR_IMAGE_DIMENSION / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

async function loadImage(file: File): Promise<{ source: CanvasImageSource; width: number; height: number; close?: () => void }> {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(file);
    return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
  }

  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { source: image, width: image.naturalWidth, height: image.naturalHeight };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function decodeOtpQrImage(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("OTP_QR_IMAGE_INVALID");
  if (file.size > MAX_QR_IMAGE_BYTES) throw new Error("OTP_QR_IMAGE_TOO_LARGE");

  const image = await loadImage(file);
  try {
    const size = imageSize(image.width, image.height);
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("OTP_QR_IMAGE_INVALID");
    context.drawImage(image.source, 0, 0, size.width, size.height);
    const pixels = context.getImageData(0, 0, size.width, size.height);
    const { default: jsQR } = await import("jsqr");
    const result = jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: "attemptBoth" });
    const value = result?.data.trim();
    if (!value) throw new Error("OTP_QR_NOT_FOUND");
    return value;
  } finally {
    image.close?.();
  }
}

import qrcode from 'qrcode-generator';
import { useMemo } from 'react';
import { Image, View } from 'react-native';

import { bytesToBase64 } from '@/lib/link/protocol';

/**
 * The pairing QR: the code + this device's id as a
 * clipkeep://link URL, for scanning instead of typing.
 * Rendered as a BMP data URI built from the QR matrix —
 * no SVG or canvas dependency, and the image is exact
 * pixels (a scaled raster QR can blur module edges).
 * Always black on white with a quiet zone, whatever the
 * theme: scanners expect that contrast.
 */
export function LinkQr({ value, size = 196 }: { value: string; size?: number }) {
  const uri = useMemo(() => qrBmpDataUri(value), [value]);
  if (!uri) return null;
  return (
    <View
      accessibilityRole="image"
      accessibilityLabel="Pairing QR code"
      style={{
        width: size,
        height: size,
        backgroundColor: '#FFFFFF',
        borderRadius: 12,
        padding: 10,
        alignSelf: 'center',
      }}>
      <Image source={{ uri }} style={{ flex: 1 }} resizeMode="contain" />
    </View>
  );
}

function qrBmpDataUri(value: string): string | null {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(value, 'Byte');
    qr.make();
    const modules = qr.getModuleCount();
    const quiet = 4;
    const scale = 10;
    const pixels = (modules + quiet * 2) * scale;
    const rowBytes = Math.ceil((pixels * 3) / 4) * 4;
    const imageBytes = rowBytes * pixels;
    const bmp = new Uint8Array(54 + imageBytes);
    const view = new DataView(bmp.buffer);
    bmp[0] = 0x42; // 'B'
    bmp[1] = 0x4d; // 'M'
    view.setUint32(2, bmp.length, true);
    view.setUint32(10, 54, true);
    view.setUint32(14, 40, true);
    view.setInt32(18, pixels, true);
    view.setInt32(22, pixels, true);
    view.setUint16(26, 1, true);
    view.setUint16(28, 24, true);
    view.setUint32(34, imageBytes, true);
    for (let y = 0; y < pixels; y += 1) {
      // BMP rows are bottom-up.
      const rowStart = 54 + (pixels - 1 - y) * rowBytes;
      const moduleRow = Math.floor(y / scale) - quiet;
      for (let x = 0; x < pixels; x += 1) {
        const moduleCol = Math.floor(x / scale) - quiet;
        const dark =
          moduleRow >= 0 &&
          moduleRow < modules &&
          moduleCol >= 0 &&
          moduleCol < modules &&
          qr.isDark(moduleRow, moduleCol);
        const shade = dark ? 0 : 255;
        const offset = rowStart + x * 3;
        bmp[offset] = shade;
        bmp[offset + 1] = shade;
        bmp[offset + 2] = shade;
      }
    }
    return `data:image/bmp;base64,${bytesToBase64(bmp)}`;
  } catch {
    return null;
  }
}

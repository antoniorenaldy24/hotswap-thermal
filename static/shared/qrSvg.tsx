/**
 * Zero-Egress Client-Side ISO/IEC 18004 QR Code SVG Component (`05` §6.5, INV-01).
 * Uses bundled `qrcode-generator` (Byte mode, ECC Level M) — zero external requests, zero `blob:` / `data:` URIs.
 */
import qrcode from 'qrcode-generator';
import { useMemo } from 'preact/hooks';

export interface QrMatrixResult {
  moduleCount: number;
  pathData: string;
}

/** Pure deterministic SVG path generator for an ISO/IEC 18004 QR code (4-module quiet zone). */
export function generateQrSvgPath(value: string): QrMatrixResult {
  const qr = qrcode(0, 'M');
  qr.addData(value || 'HOTSWAP-THERMAL');
  qr.make();
  const count = qr.getModuleCount();
  const parts: string[] = [];
  const q = 4; // standard 4-module quiet zone
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) {
        parts.push(`M${c + q},${r + q}h1v1h-1z`);
      }
    }
  }
  return {
    moduleCount: count + q * 2,
    pathData: parts.join(''),
  };
}

export interface QrSvgProps {
  value: string;
  size?: number;
  label?: string;
}

export function QrSvg({ value, size = 112, label }: QrSvgProps) {
  const qr = useMemo(() => generateQrSvgPath(value), [value]);
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${qr.moduleCount} ${qr.moduleCount}`}
      shape-rendering="crispEdges"
      role="img"
      aria-label={label ?? `QR code for ${value}`}
    >
      <title>{label ?? value}</title>
      <rect x="0" y="0" width={qr.moduleCount} height={qr.moduleCount} fill="#FFFFFF" />
      <path d={qr.pathData} fill="#0B0F14" />
    </svg>
  );
}

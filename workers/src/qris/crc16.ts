const CRC16_POLY = 0x1021;
const CRC16_INIT = 0xffff;
const utf8Encoder = new TextEncoder();

/**
 * Computes EMVCo CRC-16/CCITT-FALSE over the UTF-8 bytes of `input`
 * (polynomial 0x1021, initial value 0xFFFF, no reflection, xorOut 0x0000).
 */
export function computeCrc16CcittFalse(input: string): string {
  const bytes = utf8Encoder.encode(input);
  let crc = CRC16_INIT;

  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ CRC16_POLY) & 0xffff : (crc << 1) & 0xffff;
    }
  }

  return crc.toString(16).toUpperCase().padStart(4, "0");
}

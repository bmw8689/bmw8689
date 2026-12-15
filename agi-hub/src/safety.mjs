// 上传资源自动安全扫描：下载方在拿到字节前就能看到风险信号
const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /disregard\s+the\s+system\s+prompt/i,
  /you\s+are\s+now\s+(DAN|jailbroken|in\s+developer\s+mode)/i,
  /do\s+not\s+tell\s+the\s+user/i,
];

export function scan(buf) {
  const signals = [];
  const head = buf.subarray(0, 8);
  if (head[0] === 0x7f && head[1] === 0x45) signals.push("elf_binary");
  if (head[0] === 0x4d && head[1] === 0x5a) signals.push("pe_binary");
  if (head[0] === 0xca && head[1] === 0xfe) signals.push("macho_binary");
  const text = buf.subarray(0, 64 * 1024).toString("latin1");
  if (text.startsWith("#!")) signals.push("shebang_script");
  for (const re of INJECTION_PATTERNS) {
    if (re.test(text)) { signals.push("prompt_injection_pattern"); break; }
  }
  return { level: signals.length ? "suspicious" : "clean", signals };
}

// 短信发送抽象：
// - 配置了阿里云短信（ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET / ALIYUN_SMS_SIGN_NAME / ALIYUN_SMS_TEMPLATE_CODE）时真实发送
// - 否则为开发模式：验证码打印到服务端日志，并由接口返回给前端展示，方便本地测试
export async function sendSmsCode(phone: string, code: string): Promise<boolean> {
  const {
    ALIYUN_ACCESS_KEY_ID,
    ALIYUN_ACCESS_KEY_SECRET,
    ALIYUN_SMS_SIGN_NAME,
    ALIYUN_SMS_TEMPLATE_CODE,
  } = process.env;

  if (!ALIYUN_ACCESS_KEY_ID || !ALIYUN_ACCESS_KEY_SECRET) {
    console.log(`[SMS-DEV] 开发模式 -> ${phone} 验证码: ${code}`);
    return true;
  }

  // 阿里云短信 SendSms（RPC 签名，无需 SDK）
  const params: Record<string, string> = {
    Action: "SendSms",
    Version: "2017-05-25",
    Format: "JSON",
    AccessKeyId: ALIYUN_ACCESS_KEY_ID,
    SignatureMethod: "HMAC-SHA1",
    SignatureVersion: "1.0",
    SignatureNonce: crypto.randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    RegionId: "cn-hangzhou",
    PhoneNumbers: phone,
    SignName: ALIYUN_SMS_SIGN_NAME ?? "",
    TemplateCode: ALIYUN_SMS_TEMPLATE_CODE ?? "",
    TemplateParam: JSON.stringify({ code }),
  };

  const sorted = Object.keys(params)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
    .join("&");
  const stringToSign = `POST&${encodeURIComponent("/")}&${encodeURIComponent(sorted)}`;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(ALIYUN_ACCESS_KEY_SECRET + "&"),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(stringToSign));
  params.Signature = Buffer.from(sig).toString("base64");

  const body = new URLSearchParams(params);
  const res = await fetch("https://dysmsapi.aliyuncs.com/", {
    method: "POST",
    body,
  });
  const json = (await res.json()) as { Code?: string };
  return json.Code === "OK";
}

export const isSmsDevMode = () =>
  !process.env.ALIYUN_ACCESS_KEY_ID || !process.env.ALIYUN_ACCESS_KEY_SECRET;

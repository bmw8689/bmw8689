"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { requestSmsCode } from "@/app/actions";

export default function PhoneLoginForm() {
  const [phone, setPhone] = useState("");
  const [step, setStep] = useState<"phone" | "code">("phone");
  const [sending, startSend] = useTransition();
  const [sendError, setSendError] = useState("");
  const [devCode, setDevCode] = useState("");
  const [code, setCode] = useState("");
  const [countdown, setCountdown] = useState(0);
  const [pending, setPending] = useState(false);
  const router = useRouter();

  async function submitLogin() {
    setSendError("");
    setPending(true);
    try {
      const csrfRes = await fetch("/api/auth/csrf");
      const { csrfToken } = await csrfRes.json();
      const res = await fetch("/api/auth/callback/phone", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrfToken, phone, code }),
      });
      const sessionRes = await fetch("/api/auth/session");
      const session = await sessionRes.json();
      if (res.ok && session?.user) {
        router.push("/");
        router.refresh();
      } else {
        setSendError("验证码错误或已过期，请重新获取");
      }
    } catch {
      setSendError("网络异常，请重试");
    } finally {
      setPending(false);
    }
  }

  useEffect(() => {
    if (countdown <= 0) return;
    const t = setInterval(() => setCountdown((c) => c - 1), 1000);
    return () => clearInterval(t);
  }, [countdown]);

  async function onSend() {
    setSendError("");
    setDevCode("");
    startSend(async () => {
      const res = await requestSmsCode(phone);
      if (res.ok) {
        setStep("code");
        setCountdown(60);
        if (res.devCode) {
          setDevCode(res.devCode);
          setCode(res.devCode);
        }
      } else {
        setSendError(res.error ?? "发送失败");
      }
    });
  }

  const phoneValid = /^1[3-9]\d{9}$/.test(phone);

  return (
    <div className="mt-6 border-t border-zinc-800 pt-6 text-left">
      <h2 className="text-sm font-semibold">手机验证码登录</h2>
      <p className="mt-1 text-xs text-zinc-500">手机号即账号，无需注册，首次登录自动创建。</p>

      <div className="mt-3 flex gap-2">
        <input
          value={phone}
          onChange={(e) => setPhone(e.target.value.replace(/\D/g, "").slice(0, 11))}
          placeholder="请输入 11 位手机号"
          inputMode="numeric"
          className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-emerald-500"
        />
        {step === "phone" && (
          <button
            onClick={onSend}
            disabled={!phoneValid || sending}
            className="shrink-0 rounded-lg bg-emerald-500 px-3 py-2 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-zinc-700 disabled:text-zinc-400"
          >
            {sending ? "发送中…" : "获取验证码"}
          </button>
        )}
      </div>

      {step === "code" && (
        <div className="mt-3 space-y-3">
          <div className="flex gap-2">
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="6 位验证码"
              inputMode="numeric"
              maxLength={6}
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-emerald-500"
            />
            <button
              type="button"
              onClick={submitLogin}
              disabled={pending || code.length !== 6}
              className="shrink-0 rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 disabled:bg-zinc-700"
            >
              {pending ? "登录中…" : "登录"}
            </button>
          </div>
          <div className="flex items-center justify-between text-xs text-zinc-500">
            <button
              type="button"
              onClick={() => {
                setStep("phone");
                setDevCode("");
                setCode("");
              }}
              className="hover:text-white"
            >
              更换手机号
            </button>
            {countdown > 0 ? (
              <span>{countdown}s 后可重新发送</span>
            ) : (
              <button type="button" onClick={onSend} className="text-emerald-400 hover:underline">
                重新发送
              </button>
            )}
          </div>
        </div>
      )}

      {sendError && <p className="mt-2 text-xs text-red-400">{sendError}</p>}
      {devCode && (
        <p className="mt-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-400">
          开发模式：未配置短信服务，验证码为 <b className="font-mono">{devCode}</b>
          （已自动填入）
        </p>
      )}
    </div>
  );
}

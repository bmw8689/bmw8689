"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AuthError } from "next-auth";
import { auth, signIn, signOut } from "@/auth";
import db from "@/lib/db";
import { sendSmsCode, isSmsDevMode } from "@/lib/sms";

export async function gitHubSignIn() {
  await signIn("github", { redirectTo: "/" });
}

export async function gitHubSignOut() {
  await signOut({ redirectTo: "/" });
}

export async function requestSmsCode(
  phone: string
): Promise<{ ok: boolean; error?: string; devCode?: string }> {
  if (!/^1[3-9]\d{9}$/.test(phone)) return { ok: false, error: "请输入正确的 11 位手机号" };

  const row = db
    .prepare("SELECT sent_at FROM sms_codes WHERE phone = ?")
    .get(phone) as { sent_at: number } | undefined;
  if (row && Date.now() - row.sent_at < 60_000) {
    return { ok: false, error: "发送太频繁，请 60 秒后再试" };
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  db.prepare(
    `INSERT INTO sms_codes (phone, code, expires_at, sent_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(phone) DO UPDATE SET code=excluded.code, expires_at=excluded.expires_at, sent_at=excluded.sent_at`
  ).run(phone, code, Date.now() + 5 * 60_000, Date.now());

  const sent = await sendSmsCode(phone, code);
  if (!sent) return { ok: false, error: "验证码发送失败，请稍后重试" };

  return { ok: true, devCode: isSmsDevMode() ? code : undefined };
}

export async function phoneSignIn(
  _prev: { error?: string } | null,
  formData: FormData
) {
  try {
    await signIn("phone", {
      phone: String(formData.get("phone") ?? ""),
      code: String(formData.get("code") ?? ""),
      redirectTo: "/",
    });
  } catch (e) {
    if (e instanceof AuthError) return { error: "验证码错误或已过期，请重新获取" };
    throw e;
  }
  redirect("/");
}

export async function createTask(formData: FormData) {
  const session = await auth();
  if (!session?.user?.login) redirect("/login");

  const title = String(formData.get("title") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();
  const amount = Number(formData.get("reward") ?? "");
  const currency = String(formData.get("currency") ?? "CNY");
  const deadline = String(formData.get("deadline") ?? "").trim() || null;

  if (!title || !Number.isFinite(amount) || amount <= 0) {
    redirect("/tasks/new?error=1");
  }

  const info = db
    .prepare(
      `INSERT INTO tasks (title, description, reward_amount, reward_currency, deadline, author_login)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(title, description, amount, currency, deadline, session.user.login);

  revalidatePath("/");
  redirect(`/tasks/${info.lastInsertRowid}`);
}

export async function applyTask(taskId: number, formData: FormData) {
  const session = await auth();
  if (!session?.user?.login) redirect("/login");

  const message = String(formData.get("message") ?? "").trim();
  db.prepare(
    `INSERT INTO applications (task_id, applicant_login, message)
     VALUES (?, ?, ?)
     ON CONFLICT(task_id, applicant_login) DO UPDATE SET message=excluded.message, status='pending'`
  ).run(taskId, session.user.login, message);

  revalidatePath(`/tasks/${taskId}`);
}

export async function acceptApplication(taskId: number, applicantLogin: string) {
  const session = await auth();
  if (!session?.user?.login) redirect("/login");

  const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as
    | { author_login: string }
    | undefined;
  if (!task || task.author_login !== session.user.login) return;

  db.prepare(
    `UPDATE applications SET status = CASE WHEN applicant_login = ? THEN 'accepted' ELSE 'rejected' END WHERE task_id = ?`
  ).run(applicantLogin, taskId);
  db.prepare("UPDATE tasks SET status = 'in_progress', accepted_login = ? WHERE id = ?").run(
    applicantLogin,
    taskId
  );

  revalidatePath(`/tasks/${taskId}`);
  revalidatePath("/");
}

export async function setTaskStatus(taskId: number, status: string) {
  const session = await auth();
  if (!session?.user?.login) redirect("/login");
  if (!["open", "in_progress", "completed", "closed"].includes(status)) return;

  const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as
    | { author_login: string }
    | undefined;
  if (!task || task.author_login !== session.user.login) return;

  db.prepare("UPDATE tasks SET status = ? WHERE id = ?").run(status, taskId);
  revalidatePath(`/tasks/${taskId}`);
  revalidatePath("/");
}

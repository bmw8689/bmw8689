"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { auth, signIn, signOut } from "@/auth";
import db from "@/lib/db";

export async function gitHubSignIn() {
  await signIn("github", { redirectTo: "/" });
}

export async function gitHubSignOut() {
  await signOut({ redirectTo: "/" });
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

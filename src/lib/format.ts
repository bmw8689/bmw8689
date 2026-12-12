export interface Task {
  id: number;
  title: string;
  description: string;
  reward_amount: number;
  reward_currency: string;
  deadline: string | null;
  status: string;
  author_login: string;
  accepted_login: string | null;
  created_at: string;
  avatar_url: string | null;
}

export interface Application {
  id: number;
  task_id: number;
  applicant_login: string;
  message: string;
  status: string;
  created_at: string;
  avatar_url: string | null;
}

export const CURRENCY_SYMBOL: Record<string, string> = {
  CNY: "¥",
  USD: "$",
  USDT: "₮",
};

export const STATUS_LABEL: Record<string, string> = {
  open: "招募中",
  in_progress: "进行中",
  completed: "已完成",
  closed: "已关闭",
};

export const isPhoneLogin = (login: string) => /^1[3-9]\d{9}$/.test(login);

export const githubConfigured = () =>
  Boolean(process.env.GITHUB_ID) && !String(process.env.GITHUB_ID).startsWith("your-");

export const maskedPhone = (phone: string) =>
  `${phone.slice(0, 3)}****${phone.slice(7)}`;

export const displayName = (login: string) =>
  isPhoneLogin(login) ? `手机用户 ${maskedPhone(login)}` : login;

export const profileUrl = (login: string) =>
  isPhoneLogin(login) ? null : `https://github.com/${login}`;

// 手机号用户的本地生成头像（SVG data URI，尾号+稳定色相）
export const phoneAvatar = (phone: string) => {
  const hue = [...phone].reduce((a, c) => a + c.charCodeAt(0), 0) % 360;
  const tail = phone.slice(-4);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="32" fill="hsl(${hue} 60% 40%)"/><text x="32" y="40" font-family="sans-serif" font-size="20" font-weight="bold" fill="#fff" text-anchor="middle">${tail}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
};

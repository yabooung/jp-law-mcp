// Vercel 関数の入口: https://<デプロイ先>/usage（vercel.json で /api/usage に割り当て）。本体は build/usage-page.js
import { handleUsage } from "../build/usage-page.js";

export default function handler(req, res) {
  return handleUsage(req, res);
}

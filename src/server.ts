import { createApp } from "./app.js";
import { getSettings } from "./config.js";

if (process.env.NODE_ENV === "production") {
  const adminKey = (process.env.ADMIN_API_KEY ?? "").trim();
  if (adminKey.length < 32 || /^(change-me|changeme|replace-with|your-)/i.test(adminKey)) {
    throw new Error("Production requires a strong ADMIN_API_KEY of at least 32 characters.");
  }
}

const app = createApp();
const { port } = getSettings();

app.listen(port, "0.0.0.0", () => {
  console.log(`LLM Gateway listening on http://0.0.0.0:${port}`);
});

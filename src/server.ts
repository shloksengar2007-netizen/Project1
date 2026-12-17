import { createApp } from "./app.js";
import { getSettings } from "./config.js";

const app = createApp();
const { port } = getSettings();

app.listen(port, "0.0.0.0", () => {
  console.log(`LLM Gateway listening on http://0.0.0.0:${port}`);
});

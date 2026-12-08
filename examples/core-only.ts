// Dùng riêng lõi (src/core): không có server, không có SQLite cấu hình.
//
//   BASE_URL=https://api.openai.com/v1 API_KEY=sk-... MODEL_ID=gpt-4.1-mini \
//     npx tsx examples/core-only.ts "Xin chào"
import { join } from "node:path";
import { createPiDurableHarness } from "quick-chatbot-durable";

const { BASE_URL, API_KEY, MODEL_ID } = process.env;
const message = process.argv[2];

if (!BASE_URL || !MODEL_ID || !message) {
  console.error(
    [
      'Cách dùng: BASE_URL=<url> API_KEY=<key> MODEL_ID=<model> npx tsx examples/core-only.ts "<câu hỏi>"',
      "  BASE_URL  địa chỉ API tương thích OpenAI, ví dụ https://api.openai.com/v1",
      "  API_KEY   khóa API (bỏ trống nếu endpoint không cần)",
      "  MODEL_ID  id model, ví dụ gpt-4.1-mini",
    ].join("\n"),
  );
  process.exit(1);
}

const agent = await createPiDurableHarness({
  // Thư mục riêng của ví dụ, đã được git bỏ qua. Hội thoại nằm trong session.sqlite ở đây và còn lại sau lần chạy này.
  dataDir: join(import.meta.dirname, ".data"),
  config: { model: { baseUrl: BASE_URL, apiKey: API_KEY, modelId: MODEL_ID }, codingTools: [] },
});

let stopped = false;
try {
  for await (const event of agent.stream(message)) {
    if (event.type === "text") process.stdout.write(event.delta);
    else if (event.type === "stopped") {
      stopped = true;
      console.error(`\n[dừng: ${event.reason}]`);
    }
  }
  process.stdout.write("\n");
} finally {
  await agent.close();
}
if (stopped) process.exit(1);

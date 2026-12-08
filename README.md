# quick-chatbot-durable

Bộ khung chatbot chạy trên `pi-durable`: tắt server rồi bật lại thì hội thoại và lời nhắc vẫn chạy tiếp. Có dashboard, trang chat, widget nhúng, và phần lõi agent gọi riêng được bằng một hàm.

## Chạy nhanh

Cần Node.js 22.19 trở lên. Trên Windows cài thêm Git Bash để agent dùng được tool `bash`.

```bash
npm install
cp .env.example .env     # đặt DASHBOARD_TOKEN, để trống thì server tự sinh và in ra console
npm start
```

1. Mở `http://localhost:3031`, đăng nhập bằng `DASHBOARD_TOKEN`.
2. Tab **Models**: nhập Base URL, API key, Model ID (chuẩn OpenAI).
3. Chat thử ở khung chat góc dashboard.
4. Tab **Sessions**: tạo phòng. Tab **Chat & Widget**: tạo mã chat, chọn phòng, rồi chép link `/chat` hoặc mã nhúng widget.

## Kiến trúc
<img width="1237" height="702" alt="image" src="https://github.com/user-attachments/assets/d2963cdc-d14f-4fe2-a4e3-3134c1669e76" />

Ba tầng: `src/core` (agent) ← `src/data` (cấu hình SQLite) ← `src/server` (HTTP). Lõi không biết gì về hai tầng kia.

1. **Lõi (`src/core`)**
   - `createPiDurableHarness()`: tự tạo harness, nạp AGENTS.md, skill, hook, MCP, model.
   - Có sẵn hàm gửi và nhận: `ask` (đợi câu trả lời), `stream` (nhận chữ dần), `send`, `subscribe`, `abort`.

2. **Server**
   - Quản lý phòng chat, nhận và gửi tin, kiểm tra quyền.
   - Cấu hình nạp nóng: dashboard ghi vào `data/config.sqlite` → agent áp dụng ngay, không cần khởi động lại.

3. **UI**
   - Ba giao diện: dashboard (`/`), chat đầy đủ (`/chat`), widget nhúng (`/widget.js`).
   - Tin được đồng bộ theo chiều: `watch` của pi-durable → server → UI (đoạn cuối dùng SSE).
   - Chat nhiều người: mỗi hội thoại chỉ có 1 `watch`, `LiveHub` phát cho mọi người trong phòng.
   - Nút **Dừng**: ngắt câu trả lời và hủy các tin đang chờ của cả phòng.

4. **Phân quyền**
   - `DASHBOARD_TOKEN`: làm được mọi thứ. Chỉ dashboard tạo, xóa phòng và gán phòng cho mã chat.
   - Mã chat (`w_...`): chỉ vào được phòng được gán. `/chat` và widget là hai giao diện dùng chung mã này.

5. **Storage**
   - `data/session.sqlite`: nội dung chat và trạng thái task. `data/config.sqlite`: cấu hình, phòng, mã chat. Hai file đi thành cặp.
   - Durable (điểm chính của dự án): server khởi động lại thì `harness.resume()` chạy tiếp việc còn dở.
   - Xóa phòng chỉ ẩn nội dung. Muốn xóa hẳn: tắt server rồi chạy `npm run purge-chats`.

6. **Registry**
   - Nơi cài các extension. Extension gồm tool, task, hook và section (đoạn system prompt).
   - Skill và AGENTS.md được đưa vào system prompt qua extension `context`.
   - Mỗi MCP server đang bật thành một extension `mcp-<server>`.

7. **Tool**
   - Có sẵn: `read`, `write`, `edit`, `bash`, bật tắt ở tab **Tools**.
   - `remind` (tự viết): ngủ đến giờ rồi gửi tin nhắc vào hội thoại, agent trả lời tin đó.
   - `waiting` (tự viết): chạy một tool ở nền, xong thì gửi kết quả vào hội thoại, agent trả lời tiếp.

## Dùng lõi ở dự án khác

```bash
echo "install-links=true" > .npmrc      # tạo trước khi cài, nếu không hook sẽ không nạp được
npm install /duong/dan/toi/quick-chatbot-durable tsx
```

```ts
import { createPiDurableHarness } from "quick-chatbot-durable";

const agent = await createPiDurableHarness({
  dataDir: "./data",
  config: { model: { baseUrl: "https://api.openai.com/v1", apiKey: process.env.API_KEY, modelId: "gpt-4.1-mini" } },
});

for await (const e of agent.stream("Xin chào")) {
  if (e.type === "text") process.stdout.write(e.delta);
}
await agent.close();
```

Chạy bằng `npx tsx app.ts`. Ví dụ có sẵn: [examples/core-only.ts](examples/core-only.ts).

## Câu hỏi test

- **Đồng bộ:** mở 2 tab cùng một phòng và hỏi "Kể chuyện Thánh Gióng" → 2 tab hiện chữ cùng lúc.
- **Dừng:** đang kể thì bấm **Dừng** → phần chữ đã hiện được giữ, cả 2 tab thấy "Đã dừng".
- **`remind`:** "Nhắc tôi uống nước sau 10 giây" → agent nhắc khi đến giờ.
- **`waiting`:** "Dùng tool waiting chạy ngầm: ghi vào file test.txt từ 1 đến 50, mỗi số cách nhau 1s" → agent trả lời ngay, xong việc thì báo lại.
- **Durable:** "Nhắc tôi uống nước sau 60 giây", tắt server rồi bật lại → lời nhắc vẫn đến.
  - *(Lưu ý: lệnh `bash` đang chạy dở thì không được chạy lại; agent nhận báo lỗi bị ngắt rồi tự quyết định làm tiếp hay không.)*
- **Chọn tool:** tắt `bash` ở tab **Tools** rồi bảo agent chạy một lệnh → agent không còn tool đó.

## Lưu ý

- Đây là bản demo, bảo mật ở mức tối thiểu. Khi `bash` hoặc `read` bật, ai có mã chat cũng có thể bảo agent chạy lệnh hoặc đọc file trên máy chủ. Trước khi đưa widget lên web công khai, hãy tắt cả 4 tool.
- Mọi người trong cùng một phòng thấy chung một cuộc chat.
- Một trình duyệt mở được tối đa khoảng 6 tab chat cùng lúc. Demo nhiều người thì dùng thêm cửa sổ ẩn danh hoặc máy khác.

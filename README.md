# quick-chatbot-durable

Bộ khung chatbot chạy trên `pi-durable`: tắt server rồi bật lại thì hội thoại và lời nhắc vẫn chạy tiếp. Có dashboard cho admin, trang chat cho nhóm nhỏ (mỗi người một user, tự tạo phòng và mời nhau), và phần lõi agent gọi riêng được bằng một hàm.

## Chạy nhanh

Cần Node.js 22.19 trở lên. Trên Windows cài thêm Git Bash để agent dùng được tool `bash`.

```bash
npm install
cp .env.example .env     # đặt ADMIN_TOKEN, để trống thì server tự sinh và in ra console
npm start
```

1. Mở `http://localhost:3031`, đăng nhập bằng `ADMIN_TOKEN` (`DASHBOARD_TOKEN`, tên cũ, vẫn được đọc).
2. Tab **Models**: nhập Base URL, API key, Model ID (chuẩn OpenAI).
3. Tab **Users**: bấm **Tạo user** cho từng người → được user id và token (token chỉ hiện một lần). Gửi cho họ link `/chat?token=...`.
4. Người dùng mở link, tự đặt tên, bấm **Phòng mới**, rồi thêm người khác vào phòng bằng user id của họ.
5. Tab **Sessions**: xem, mở và xóa mọi phòng; nút **Log** xem lỗi của từng phòng. Tab **Logs**: báo lỗi hệ thống của pi-durable.

## Kiến trúc

Ba tầng: `src/core` (agent) ← `src/data` (cấu hình SQLite) ← `src/server` (HTTP). Lõi không biết gì về hai tầng kia.

1. **Lõi (`src/core`)**
   - `createPiDurableHarness()`: tự tạo harness, nạp AGENTS.md, skill, hook, MCP, model.
   - Có sẵn hàm gửi và nhận: `ask` (đợi câu trả lời), `stream` (nhận chữ dần), `send`, `subscribe`, `abort`.

2. **Server**
   - Quản lý phòng chat, nhận và gửi tin, kiểm tra quyền.
   - Cấu hình nạp nóng: dashboard ghi vào `data/config.sqlite` → agent áp dụng ngay, không cần khởi động lại.

3. **UI**
   - Hai giao diện: dashboard của admin (`/`) và trang chat (`/chat`). Widget nhúng tạm bỏ, có thể làm lại sau.
   - Tin được đồng bộ theo chiều: `watch` của pi-durable → server → UI (đoạn cuối dùng SSE).
   - Chat nhiều người: mỗi hội thoại chỉ có 1 `watch`, `LiveHub` phát cho mọi người trong phòng.
   - Nút **Dừng**: ngắt câu trả lời và hủy các tin đang chờ của cả phòng.

4. **Phân quyền**
   - `ADMIN_TOKEN`: làm được mọi thứ: cài đặt agent, cấp, cấp lại token và xóa user, xem, mở và xóa mọi phòng, xem log lỗi. Admin không tạo phòng.
   - User: admin cấp một id công khai (`u_...`, dùng để được mời) và một token bí mật (`ut_...`, để đăng nhập; server chỉ lưu bản băm). Tên do user tự đặt, không trùng nhau.
   - User chỉ thấy phòng mình tạo hoặc được thêm vào. Chủ phòng thêm, bớt thành viên, đổi tiêu đề, xóa phòng; thành viên chat được ngay và tự rời được.
   - Cấp lại token: token cũ hết hiệu lực ngay. Xóa user: các phòng user đó làm chủ bị xóa theo.

5. **Storage**
   - `data/session.sqlite`: nội dung chat và trạng thái task. `data/config.sqlite`: cấu hình, user, phòng, thành viên, báo lỗi của pi-durable (tối đa 5000 dòng). Hai file đi thành cặp.
   - Log lỗi theo phòng: lỗi model và lỗi tool đọc thẳng từ lịch sử chat, không lưu thêm.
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

- **User và phòng:** tạo 2 user ở tab **Users**, mở link của mỗi người ở 2 cửa sổ (một cửa sổ ẩn danh). User A tạo phòng và thêm user id của B → B thấy phòng và chat được ngay. A bớt B → B bị đưa ra khỏi phòng.
- **Đồng bộ:** mở 2 tab cùng một phòng và hỏi "Kể chuyện Thánh Gióng" → 2 tab hiện chữ cùng lúc.
- **Dừng:** đang kể thì bấm **Dừng** → phần chữ đã hiện được giữ, cả 2 tab thấy "Đã dừng".
- **`remind`:** "Nhắc tôi uống nước sau 10 giây" → agent nhắc khi đến giờ.
- **`waiting`:** "Dùng tool waiting chạy ngầm: ghi vào file test.txt từ 1 đến 50, mỗi số cách nhau 1s" → agent trả lời ngay, xong việc thì báo lại.
- **Durable:** "Nhắc tôi uống nước sau 60 giây", tắt server rồi bật lại → lời nhắc vẫn đến.
  - *(Lưu ý: lệnh `bash` đang chạy dở thì không được chạy lại; agent nhận báo lỗi bị ngắt rồi tự quyết định làm tiếp hay không.)*
- **Chọn tool:** tắt `bash` ở tab **Tools** rồi bảo agent chạy một lệnh → agent không còn tool đó.
- **Log lỗi:** cho model sai API key ở tab **Models** rồi chat → tab **Sessions**, nút **Log** của phòng đó hiện lỗi model.

## Lưu ý

- Đây là bản demo, bảo mật ở mức tối thiểu. Khi `bash` hoặc `read` bật, mọi user đều có thể bảo agent chạy lệnh hoặc đọc file trên máy chủ. Chỉ cấp user cho người tin được, hoặc tắt cả 4 tool.
- Không có giới hạn tốc độ: một user có thể tạo bao nhiêu phòng, gửi bao nhiêu tin cũng được.
- Mọi người trong cùng một phòng thấy chung một cuộc chat.
- Một trình duyệt mở được tối đa khoảng 6 tab chat cùng lúc. Demo nhiều người thì dùng thêm cửa sổ ẩn danh hoặc máy khác.

# quick-chatbot-durable

Dự án để mọi người trải nghiệm thử **durable agent**: con agent mà bạn giao việc kéo dài cả năm nó cũng làm được. 🐢

Tắt server? Nó đợi. Mất điện? Nó đợi. Bật máy lên lại, nó làm tiếp như chưa có gì xảy ra. Bạn cứ nhắn *"nhắc tôi bỏ thuốc sau 365 ngày"*, một năm sau nó vẫn nhớ. Còn bạn có bỏ hay không thì nó chịu.

Bên trong là một phòng chat nhóm: rủ bạn bè vào, cùng sai vặt một con agent biết chạy lệnh, sửa file, nhắc hẹn và cày việc ở nền. Làm cho vui là chính, chạy trên `pi-durable`.

## Agent thường và agent lì đòn

Agent thường giống nhân viên thời vụ: tắt cửa sổ là nghỉ việc. `pi-durable` ghi từng bước xuống đĩa nên sập kiểu gì cũng quay lại làm tiếp.

| Điểm yếu thường gặp ở coding agent | pi-durable làm thế nào | Thử trong dự án này |
|---|---|---|
| Đang làm mà sập thì phải mở lại phiên và bảo nó làm tiếp | Tự chạy tiếp từ bước đã lưu gần nhất | Tắt server lúc agent đang trả lời, rồi bật lại |
| Lời nhắc và việc nền mất theo tiến trình | Lưu thành task trên đĩa, ngủ qua được cả lần khởi động lại | "Nhắc tôi uống nước sau 60 giây", tắt server rồi bật lại |
| Gửi lại sau khi rớt mạng dễ làm một việc hai lần | Gửi lại cùng một mã yêu cầu thì chỉ tính một lần | Lời nhắc không bị gửi trùng sau khi khởi động lại |
| Phiên gắn với một người, một cửa sổ | Hội thoại nằm trong kho lưu trữ, nhiều nơi cùng theo dõi được | Mở một phòng ở hai cửa sổ, chữ hiện ra cùng lúc |

Cũng có lúc nó chịu thua: lệnh `bash` đang chạy mà sập thì nó không tự chạy lại, chỉ biết là bị ngắt rồi tự tính tiếp. Và `pi-durable` còn đang thử nghiệm, nên muốn chờ đủ một năm thì đừng vội nâng phiên bản. 😄

## Lợi ích

- **Không mất việc khi server tắt.** Hội thoại, lời nhắc và việc nền đều được khôi phục. Lời nhắc hẹn từ trước vẫn đến dù server đã khởi động lại.
- **Cả nhóm dùng chung một agent.** Mọi người trong phòng thấy cùng cuộc chat, chữ hiện ra cùng lúc. Agent biết ai đang nói vì mỗi tin đều kèm tên người gửi.
- **Không phải chờ agent.** Giao việc lâu cho agent chạy nền rồi chat tiếp, xong việc agent tự báo.
- **Đổi cấu hình không cần khởi động lại.** Sửa model, tool hay skill trên dashboard là có hiệu lực ngay.
- **Không phụ thuộc một nhà cung cấp.** Dùng được mọi model có API tương thích OpenAI.
- **Dễ cài, dễ dùng lại.** Dữ liệu nằm trong file SQLite nên không phải cài database. Phần agent tách riêng, gọi được từ dự án khác.

## Chức năng

**Trang chat** (`/chat`, cho người dùng)
- Đăng nhập bằng link admin gửi, tự đặt tên.
- Tạo phòng, mời người khác bằng user id, xem ai đang online.
- Xem câu trả lời hiện dần, bấm **Dừng** để ngắt giữa chừng mà vẫn giữ phần đã hiện.
- Mất mạng thì trang tự kết nối lại và tải bù phần bị lỡ.

**Dashboard** (`/`, cho admin)

| Tab | Dùng để |
|---|---|
| **Sessions** | Xem, mở, xóa các phòng và đọc log lỗi của từng phòng |
| **Users** | Cấp tài khoản, cấp lại token, xóa user |
| **Logs** | Xem lỗi của toàn hệ thống |
| **Models** | Khai báo các model và chọn model đang dùng |
| **AGENTS.md** | Viết chỉ dẫn chung cho agent, áp dụng cho mọi phòng |
| **Skills** | Thêm bản hướng dẫn cho từng loại việc, agent đọc khi cần |
| **Tools** | Bật tắt các tool có sẵn |
| **MCP** | Nối agent với công cụ bên ngoài qua MCP server |
| **Hooks** | Viết code TypeScript can thiệp vào quá trình agent chạy |
| **Reminders** | Xem và hủy các lời nhắc đang chờ |

## Chạy nhanh

Cần Node.js 22.19 trở lên. Trên Windows cần thêm Git Bash để agent dùng được tool `bash`.

```bash
npm install
cp .env.example .env     # rồi đặt ADMIN_TOKEN trong .env
npm start
```

1. Mở `http://localhost:3031`, đăng nhập bằng `ADMIN_TOKEN`.
2. Tab **Models**: nhập Base URL, API key và Model ID (API tương thích OpenAI).
3. Tab **Users**: bấm **Tạo user**, gửi cho người đó link `/chat?token=...`. Token chỉ hiện một lần.
4. Người dùng mở link, đặt tên, bấm **Phòng mới**, rồi thêm người khác bằng user id của họ.

## Cấu hình

Đặt trong `.env`:

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `ADMIN_TOKEN` | tự sinh, in ra console, đổi sau mỗi lần khởi động | Mật khẩu dashboard |
| `PORT` | `3031` | Cổng của server |
| `HOST` | `0.0.0.0` | Địa chỉ lắng nghe; mặc định máy khác trong mạng LAN cũng vào được |
| `DATA_DIR` | `./data` | Nơi lưu dữ liệu |
| `WORKSPACE_DIR` | thư mục hiện tại | Thư mục làm việc của agent |

## Phân quyền

| | Làm được gì |
|---|---|
| **Admin** | Cài đặt agent; cấp, cấp lại token và xóa user; xem, mở, xóa mọi phòng. Không tạo phòng. |
| **Chủ phòng** | Thêm và bớt thành viên, đổi tiêu đề, xóa phòng. |
| **Thành viên** | Chat, bấm **Dừng**, rời phòng. Chỉ thấy phòng mình tham gia. |

- Cấp lại token thì token cũ hết hiệu lực ngay.
- Xóa user thì các phòng người đó làm chủ bị xóa theo.

## Tool của agent

| Tool | Công dụng |
|---|---|
| `read`, `write`, `edit`, `bash` | Đọc, ghi, sửa file và chạy lệnh. Bật tắt ở tab **Tools**. |
| `remind` | Hẹn giờ; đến giờ thì agent nhắc trong phòng chat. |
| `waiting` | Chạy một tool ở nền, xong thì agent báo kết quả. |

Thêm tool khác bằng MCP server, ở tab **MCP**.

## Cách hoạt động

```mermaid
flowchart LR
  UI["public<br/>dashboard, trang chat"] <-->|HTTP, SSE| Server["src/server<br/>API, phân quyền"]
  Server --> Data["src/data<br/>cấu hình, user, phòng"]
  Server --> Core["src/core<br/>agent trên pi-durable"]
  Data --> DB1[("config.sqlite")]
  Core --> DB2[("session.sqlite")]
```

Mỗi phòng ứng với một hội thoại riêng của agent. `config.sqlite` biết phòng có những ai và trỏ tới hội thoại nào; `session.sqlite` giữ nội dung hội thoại và các việc đang chạy. Hai file đi thành cặp, sao lưu thì chép cả hai.

**Khi có người gửi tin:**

1. Server kiểm tra người gửi có trong phòng không, rồi tìm hội thoại của phòng đó.
2. Server gắn tên thành `[Tên]: nội dung` và giao cho agent. Nếu agent đang bận, tin được xếp hàng.
3. Agent gọi model, chạy tool khi cần, và ghi từng bước vào `session.sqlite`.
4. Câu trả lời được đẩy dần về mọi tab đang mở phòng.

**Khi đặt lời nhắc hoặc chạy nền:** agent lưu một việc xuống đĩa rồi trả lời ngay. Đến giờ hoặc xong việc, kết quả được gửi vào phòng như một tin mới và agent trả lời tin đó.

**Khi server khởi động lại:** agent đọc `session.sqlite` và chạy tiếp những việc còn dở.

**Khi admin đổi cấu hình:** dashboard ghi vào `config.sqlite`, agent nạp lại ngay.

Xóa phòng chỉ ẩn nội dung. Muốn xóa hẳn: tắt server, chạy `npm run purge-chats -- --dry-run` để xem trước, rồi `npm run purge-chats`. Lệnh này tạo bản sao lưu còn chứa nội dung đã xóa; kiểm tra xong thì xóa bản đó.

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

console.log(await agent.ask("Xin chào"));
await agent.close();
```

Chạy bằng `npx tsx app.ts`. Muốn nhận chữ dần thì dùng `agent.stream()`, xem [examples/core-only.ts](examples/core-only.ts).

## Lưu ý

- **Chỉ để demo và dùng cá nhân, bảo mật tối thiểu.** Khi các tool `read`, `write`, `edit`, `bash` bật, mọi user đều có thể bảo agent đọc, sửa file hoặc chạy lệnh trên máy chủ. Chỉ cấp tài khoản cho người tin được, hoặc tắt cả bốn.
- Không giới hạn số phòng và số tin nhắn của mỗi user.
- Một trình duyệt mở được khoảng 6 tab chat cùng lúc. Cần nhiều hơn thì dùng cửa sổ ẩn danh hoặc máy khác.

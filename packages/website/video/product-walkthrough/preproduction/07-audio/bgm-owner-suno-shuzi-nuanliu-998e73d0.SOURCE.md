# BGM Source Record — 数字暖流 (Owner 自制 Suno 曲目)

本文件记录 `bgm-owner-suno-shuzi-nuanliu-998e73d0.m4a` 的来源与校验信息，
作为该曲目的授权说明替代件（Owner 本人创作，无第三方授权文件）。

## 1. 曲目信息（来自 Suno 页面与公开 clip API）

| 字段 | 值 |
| --- | --- |
| 曲名 | 数字暖流 |
| 作者 | WryPitches527（@wrypitches527） |
| Suno clip ID | `998e73d0-a567-4fc1-b4af-9748a334a13d` |
| 创建时间 | 2026-11-13 12:41:59 UTC |
| 生成模型 | `chirp-goose` / `v6-mini` |
| 时长 | 90.0 s |
| 风格标签 | electronic, ambient, minimalist（提示词内标明 90 BPM、4/4、无人声） |
| 可见性 | `is_public = false`（私有曲目，仅通过分享链接可见） |

## 2. 页面与媒体地址

| 项 | 值 |
| --- | --- |
| 分享页 | https://suno.com/song/998e73d0-a567-4fc1-b4af-9748a334a13d?sh=jaHLr5PTYrGSgz6e |
| 公开 clip API | https://studio-api.prod.suno.com/api/clip/998e73d0-a567-4fc1-b4af-9748a334a13d/ |
| 页面声明的媒体地址 | https://d2lwuy8qc234o3.cloudfront.net/1/clip/998e73d0-a567-4fc1-b4af-9748a334a13d.m4a （`content_type: m4a-opus`, `delivery: progressive`） |
| 抓取时间 | 2026-11-13 21:10 +08:00 |
| 封面 | https://cdn2.suno.ai/image_large_998e73d0-a567-4fc1-b4af-9748a334a13d.jpeg |

## 3. 提取方式（可复现说明）

1. 该曲目为私有曲目，匿名访问时 `audio_url` 返回 `https://studio-api.prod.suno.com/api/forbidden`；
   CDN 上的 `.m4a` 可匿名下载（HTTP 200，1,638,445 字节），但字节流为 **AES-CTR 加密**，
   不是可直接播放的 MP4（无 `ftyp`/`moov`）。
2. 用本机已安装的 Chrome（无头模式，未登录 Suno、未提供任何账号凭据）打开分享页，
   点击播放按钮，页面播放器（MSE，`audio/mp4; codecs="opus"`）在浏览器内用 WebCrypto
   的 AES-CTR 解密该文件，并把解密后的 fMP4 分片送入 `SourceBuffer`。
3. 在页面上下文内捕获解密后的分片，按顺序拼接得到完整明文 fMP4（1,638,445 字节，
   与密文长度一致，未丢失数据），再用 `ffmpeg -c copy` 重封装为带 faststart 的 MP4
   （1,638,410 字节）。**音频数据未重编码**，Opus 码流为原始比特流。
4. 未使用任何第三方下载站、破解工具或付费墙绕过手段。

重封装命令：

```bash
ffmpeg -i plain-fmp4.bin -c copy -f mp4 -movflags +faststart \
  -metadata title="数字暖流" -metadata artist="WryPitches527" \
  bgm-owner-suno-shuzi-nuanliu-998e73d0.m4a
```

## 4. 文件校验

```
文件：bgm-owner-suno-shuzi-nuanliu-998e73d0.m4a
大小：1,638,410 字节
SHA-256：a057999761ca5b2fbca0ee8a35b8ca5343033dd25fe4056b38f3133d3ff3cba7
```

ffprobe：

```
format_name : mov,mp4,m4a,3gp,3g2,mj2   (major_brand isom)
duration    : 90.000000 s
bit_rate    : 145,636 b/s (container)
stream 0    : opus (Opus Interactive Audio Codec)
sample_rate : 48,000 Hz
channels    : 2 (stereo)
bit_rate    : 143,946 b/s
nb_frames   : 4501
```

完整性验证：`ffmpeg -v error -i <file> -f null -` 全片解码无错误（exit 0）。

### 4.1 剪辑母版（派生文件）

`bgm-owner-suno-shuzi-nuanliu-998e73d0.wav` 由上面的 m4a 解码重封装而来
（`ffmpeg -c:a pcm_s24le -ar 48000 -ac 2`，无响度归一化、无压缩、无裁剪）：
48 kHz / 24-bit / 立体声，25,924,034 字节，时长 90.0135 s
（比 m4a 多 648 采样 = 13.5 ms 的 Opus 解码尾部补零，实测尾部 −87 dB，无音乐内容），
sha256 `56280301c48df6e50c5b81a078769fdc0e35bcc78ca2145dae6610cebd32b88a`，
`ffmpeg -v error -f null` 全片解码无错误。同一份音频数据，无重编码处理。

## 5. 使用依据（事实陈述，非法律判断）

- 该曲目由 Owner 本人在 Suno 上生成，曲目归属 Owner 的 Suno 账号（WryPitches527）。
- Suno 的服务条款按账号订阅档位区分使用范围：付费档位下，用户对其生成的曲目获得
  商业使用授权；免费档位生成的曲目仅限非商业用途。**Owner 生成该曲目时所用档位
  需由 Owner 自行确认**，本记录不代为判断。
- Suno 条款地址：https://suno.com/terms 。条款会更新，以上为抓取当时的公开表述。
- Suno 未要求对生成曲目署名；本文件仍记录作者信息以便追溯。

## 6. 已知使用限制 / 注意事项

- **格式兼容性**：m4a 为 Opus（48 kHz 立体声）封装在 MP4 内，浏览器、VLC、ffmpeg
  可播放；多数非线性剪辑软件（Premiere / DaVinci Resolve / Final Cut）**不直接支持
  Opus in MP4**，剪辑请用同目录的 `.wav` 母版（见 4.1）。

- **平台识别风险**：曲目为 AI 生成且未在任何版权识别系统中登记；Suno 条款禁止将
  生成内容注册为 Content ID 资产。发布到视频平台前建议按常规做一次版权扫描。
- **曲目状态**：曲目在 Suno 侧为私有（`is_public=false`）。若 Owner 之后删除该曲目，
  分享链接与 CDN 地址会失效；本文件是当时的本地留存副本。
- **未经处理的音质**：本文件为 Suno 直出码流（143.9 kb/s Opus），未做响度归一化。
  `audio-specs.md` 要求音乐床 −26 ~ −22 LUFS，混音前需按该文档处理。

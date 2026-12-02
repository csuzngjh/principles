# 一键重渲染：配音 → 逐章画面 → 全片合片（画面拼接 / 连续音床 / 烧字幕）→ 校验。
#
#   pwsh -File scripts/render-all.ps1                              # 全流程
#   pwsh -File scripts/render-all.ps1 -SkipVoice                   # 复用已有配音，重渲画面并合片
#   pwsh -File scripts/render-all.ps1 -SkipVoice -SkipRender       # 只做合片（复用分章画面）
#   pwsh -File scripts/render-all.ps1 -Only ch05                   # 只重渲单章画面
#
# 输出：renders/principles-disciple-product-walkthrough-zh-1080p.mp4
# 中间件：.tmp/render/（画面拼接件、混音母带、响度测量）
#
# 合片设计要点（不要退回“逐章音轨 + 逐章烧字幕 + concat -c copy”）：
#   * 画面：8 个分章 .video.mp4 编码参数完全一致，用 concat demuxer + -c copy
#     拼接，画面只再经历一次编码（烧字幕那一次）。
#   * 声音：BGM 从同一母带按绝对起点切片，若逐章混音会在每个接缝处丢失
#     alimiter 的尾样本（实测少 50–140 ms），因此整片一次性混音，
#     既没有接缝，也不会重复淡入淡出。
#   * 字幕：SRT 没有 PlayRes，libass 会按 384x288 假设放大字号；
#     统一用 build-subtitles.mjs 产出的 1920x1080 ASS 烧入。
param(
  [string[]]$Only = @(),
  [switch]$SkipRender,
  [switch]$SkipVoice
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$project = Split-Path -Parent $here
Push-Location $project

function Need([string]$exe) {
  if (-not (Get-Command $exe -ErrorAction SilentlyContinue)) {
    throw "$exe not found on PATH. Run the PATH fix first."
  }
}
Need ffmpeg
Need ffprobe
if (-not $SkipRender) { Need hyperframes }

$manifest = Get-Content "assets\audio\vo\timing.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$total = [double]$manifest.total
$bgm = "assets\audio\bgm\bgm-bed-340s.wav"
$work = ".tmp\render"
New-Item -ItemType Directory -Force -Path "renders\chapters", "renders\subs", "renders\audio", $work | Out-Null

if (-not $SkipVoice) {
  Write-Output "== voice-over =="
  & "$here\build-voiceover.ps1" | Out-Null
  & node "$here\build-subtitles.mjs"
  & node "$here\build-index.mjs" | Select-Object -First 1
}

$chapters = @($manifest.chapters)
$selected = if ($Only.Count -gt 0) { @($chapters | Where-Object { $Only -contains $_.id }) } else { $chapters }

if (-not $SkipRender) {
  Write-Output "== lint =="
  & hyperframes lint . | Select-Object -Last 2

  foreach ($chapter in $selected) {
    $start = [double]$chapter.start
    $end = [math]::Round($start + [double]$chapter.duration, 3)
    Write-Output ("== render {0} {1:N3}-{2:N3}s ==" -f $chapter.id, $start, $end)
    & hyperframes render . --start $start --end $end -o "renders\chapters\$($chapter.id).video.mp4" | Select-Object -Last 2
  }
}

if ($Only.Count -gt 0) {
  Write-Output "single-chapter mode: assembly skipped"
  Pop-Location
  return
}

# ---------------------------------------------------------------- picture ----
Write-Output "== picture concat =="
$list = "renders\chapters\concat.txt"
($chapters | ForEach-Object { "file '$($_.id).video.mp4'" }) | Set-Content -Path $list -Encoding ASCII
$picture = "$work\_picture.mp4"
& ffmpeg -nostdin -hide_banner -loglevel error -y -f concat -safe 0 -i $list -c copy $picture
if ($LASTEXITCODE -ne 0) { throw "picture concat failed" }

# ------------------------------------------------------------------ sound ----
# 整片连续音床：VO 逐章 WAV 本身按绝对时间首尾相接（build-voiceover.ps1 保证），
# BGM 从同一母带一次性取到片尾，因此不存在跨章接缝。
Write-Output "== sound mix =="
$voArgs = @()
$voChains = @()
$voLabels = @()
for ($i = 0; $i -lt $chapters.Count; $i++) {
  $voArgs += @("-i", "assets\audio\vo\$($chapters[$i].id).wav")
  $voChains += "[" + $i + ":a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono[vo" + $i + "]"
  $voLabels += "[vo" + $i + "]"
}
$bgmIdx = $chapters.Count
$mixFilter = ($voChains -join ";") + ";" +
  ($voLabels -join "") + "concat=n=$($chapters.Count):v=0:a=1[vom];" +
  "[vom]highpass=f=85,acompressor=threshold=-20dB:ratio=2.2:attack=6:release=180,asplit=2[vo][vo2];" +
  "[" + $bgmIdx + ":a]atrim=0:$total,asetpts=N/SR/TB,volume=0.30[bgm];" +
  "[bgm][vo]sidechaincompress=threshold=0.05:ratio=5:attack=6:release=320[bgmc];" +
  "[bgmc][vo2]amix=inputs=2:duration=first:dropout_transition=0[aout]"
$mix = "$work\_mix.wav"
& ffmpeg -nostdin -hide_banner -loglevel error -y @voArgs -i $bgm -filter_complex $mixFilter -map "[aout]" -c:a pcm_s24le -ar 48000 -ac 2 $mix
if ($LASTEXITCODE -ne 0) { throw "sound mix failed" }

# ------------------------------------------------------------- loudness ------
Write-Output "== loudness measure =="
$probe = & ffmpeg -nostdin -hide_banner -i $mix -af "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json" -f null - 2>&1 | Out-String
$hit = [regex]::Match($probe, '\{[^{}]*"input_i"[^{}]*\}')
if (-not $hit.Success) { throw "loudnorm measurement failed:`n$probe" }
$stats = $hit.Value | ConvertFrom-Json
Write-Output ("   measured I={0} LUFS  TP={1} dBTP  LRA={2} LU" -f $stats.input_i, $stats.input_tp, $stats.input_lra)
$loudnorm = "loudnorm=I=-16:TP=-1.5:LRA=11" +
  ":measured_I=" + $stats.input_i +
  ":measured_TP=" + $stats.input_tp +
  ":measured_LRA=" + $stats.input_lra +
  ":measured_thresh=" + $stats.input_thresh +
  ":offset=" + $stats.target_offset +
  ":linear=true"

# ---------------------------------------------------------------- mux ------
Write-Output "== burn subtitles + mux =="
$final = "renders\principles-disciple-product-walkthrough-zh-1080p.mp4"
# loudnorm 的 3 s 前瞻缓冲会吞掉尾部样本，直接 -shortest 会裁掉最后几帧画面；
# 因此给声音补静音，并以画面实际时长为准裁切。
$picDur = [double](& ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 $picture)
$graph = "[0:v]ass=SUBTITLES_ZH.ass:fontsdir=assets/fonts[vout];[1:a]${loudnorm},apad[aout]"
& ffmpeg -nostdin -hide_banner -loglevel error -y -i $picture -i $mix -filter_complex $graph `
  -map "[vout]" -map "[aout]" `
  -c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p -r 30 -profile:v high -level:v 4.1 `
  -c:a aac -b:a 192k -ar 48000 -ac 2 `
  -movflags +faststart -t $picDur $final
if ($LASTEXITCODE -ne 0) { throw "final mux failed" }

# -------------------------------------------------------------- verify ------
Write-Output "== verify =="
& ffprobe -v error -show_entries format=duration,size -show_entries stream=codec_name,width,height,r_frame_rate,pix_fmt,sample_rate,channels -of json $final
& ffmpeg -nostdin -v error -i $final -f null NUL
if ($LASTEXITCODE -eq 0) { Write-Output "decode: OK" }
$sha = (Get-FileHash $final -Algorithm SHA256).Hash
Write-Output "sha256: $sha"
Write-Output ("expected duration: {0:N3}s" -f $total)

Pop-Location

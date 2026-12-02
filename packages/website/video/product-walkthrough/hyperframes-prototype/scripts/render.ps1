# 一键校验 + 渲染（PowerShell）
# 用法：
#   pwsh -File scripts/render.ps1
#   pwsh -File scripts/render.ps1 -SkipCheck
param(
  [switch]$SkipCheck
)

$ErrorActionPreference = "Stop"

# Trae 终端可能没有继承完整 PATH，先补齐
$machinePath = [Environment]::GetEnvironmentVariable('PATH', 'Machine')
$userPath = [Environment]::GetEnvironmentVariable('PATH', 'User')
if ($machinePath) { $env:PATH = "$env:PATH;$machinePath" }
if ($userPath) { $env:PATH = "$env:PATH;$userPath" }

$project = Split-Path -Parent $PSScriptRoot
$output = Join-Path $project "renders\pd-prototype-zh-35s.mp4"
$validator = Join-Path $project "..\preproduction\08-scripts\validate-video.ps1"

Write-Host "== 1/6 lint =="
hyperframes lint $project
if ($LASTEXITCODE -ne 0) { throw "lint failed" }

if (-not $SkipCheck) {
  Write-Host "== 2/6 check（浏览器布局 / 可读性 / 媒体 / 音频）=="
  hyperframes check $project --budget 240s
  if ($LASTEXITCODE -ne 0) { throw "check failed" }
}

Write-Host "== 3/6 render =="
New-Item -ItemType Directory -Force -Path (Join-Path $project "renders") | Out-Null
hyperframes render $project -o $output
if ($LASTEXITCODE -ne 0) { throw "render failed" }

Write-Host "== 4/6 ffprobe + full decode =="
ffprobe -v error -show_entries stream=codec_type,codec_name,width,height,r_frame_rate,nb_frames,pix_fmt,sample_rate,channels,duration -show_entries format=duration,size -of default=nw=1 $output
ffmpeg -v error -i $output -f null -
if ($LASTEXITCODE -ne 0) { throw "decode failed" }

Write-Host "== 5/6 音频响度（ebur128，目标 −24 ~ −20 LUFS）=="
ffmpeg -hide_banner -nostats -i $output -map 0:a:0 -af "ebur128=peak=true" -f null - 2>&1 |
  Select-String -Pattern "I:|LRA:|Peak:" | Select-Object -Last 4

Write-Host "== 6/6 validate-video.ps1 =="
& $validator -Path $output -ExpectWidth 1920 -ExpectHeight 1080 -ExpectFps 30 -MinDuration 34.9 -MaxDuration 35.1

Write-Host ""
Write-Host "输出：$output"
Write-Host ("SHA-256：" + (Get-FileHash $output -Algorithm SHA256).Hash.ToLower())

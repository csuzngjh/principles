#Requires -Version 5.1
<#
  Principles Disciple — 20 秒创意样片 一键重渲染
  用法：
    .\scripts\render.ps1                 # 完整流程（lint → check → 渲染两次 → 校验）
    .\scripts\render.ps1 -SkipCheck      # 跳过 check
    .\scripts\render.ps1 -Once           # 只渲染一次（不做复现比对）
#>
[CmdletBinding()]
param(
  [switch]$SkipCheck,
  [switch]$Once
)

$ErrorActionPreference = 'Stop'

# --- Trae / IDE  terminals may not inherit the full system PATH -----------------
$machinePath = [Environment]::GetEnvironmentVariable('PATH', 'Machine')
$userPath    = [Environment]::GetEnvironmentVariable('PATH', 'User')
$env:PATH    = "$env:PATH;$machinePath;$userPath"

$projectRoot = Split-Path -Parent $PSScriptRoot
$output      = Join-Path $projectRoot 'renders\pd-creative-v2-zh-20s.mp4'
$repro       = Join-Path $projectRoot 'renders\pd-creative-v2-zh-20s.repro.mp4'

Push-Location $projectRoot
try {
  Write-Host "== 1/6  lint =="
  hyperframes lint

  if (-not $SkipCheck) {
    Write-Host "== 2/6  check =="
    hyperframes check --budget 240s
  } else {
    Write-Host "== 2/6  check (skipped) =="
  }

  Write-Host "== 3/6  render =="
  hyperframes render -o $output

  if (-not $Once) {
    Write-Host "== 4/6  render again (determinism) =="
    hyperframes render -o $repro
    $h1 = (Get-FileHash $output -Algorithm SHA256).Hash
    $h2 = (Get-FileHash $repro  -Algorithm SHA256).Hash
    if ($h1 -ne $h2) {
      throw "渲染不确定：$h1 != $h2"
    }
    Write-Host "    identical: $h1"
  } else {
    Write-Host "== 4/6  determinism (skipped) =="
  }

  Write-Host "== 5/6  probe =="
  ffprobe -v error -show_entries format=duration,size -show_entries stream=codec_name,width,height,pix_fmt,r_frame_rate,nb_frames,sample_rate,channels -of default=noprint_wrappers=1 $output

  Write-Host "== 6/6  full decode =="
  ffmpeg -v error -i $output -f null NUL
  if ($LASTEXITCODE -ne 0) { throw "全量解码失败 (exit $LASTEXITCODE)" }

  Write-Host ""
  Write-Host "DONE  $output"
  Write-Host "SHA256 $((Get-FileHash $output -Algorithm SHA256).Hash)"
}
finally {
  Pop-Location
}

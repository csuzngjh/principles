# Build the Mandarin voice-over from VOICEOVER_ZH.json using the local Windows
# SAPI 5 Chinese voice (offline, no third-party service), then emit per-chapter
# WAVs plus a timing manifest used by the compositions and the subtitle builder.
#
# Usage:
#   pwsh -File scripts/build-voiceover.ps1 [-Voice "Microsoft Kangkang"] [-Rate -2]
param(
  [string]$Voice = "Microsoft Kangkang",
  [int]$Rate = -2,
  [double]$LeadIn = 0.55,
  [double]$TailPad = 0.65
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$project = Split-Path -Parent $here
$spec = Get-Content (Join-Path $project "VOICEOVER_ZH.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$tmp = Join-Path $project ".tmp\vo"
$outDir = Join-Path $project "assets\audio\vo"
New-Item -ItemType Directory -Force -Path $tmp, $outDir | Out-Null

Add-Type -AssemblyName System.Speech
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(
  48000,
  [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
  [System.Speech.AudioFormat.AudioChannel]::Mono
)

function Get-Duration([string]$file) {
  $d = & ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 $file
  return [double]$d
}

$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.SelectVoice($Voice)
$synth.Rate = $Rate

$chapters = @()
$cursor = 0.0
$totalLines = 0
foreach ($chapter in $spec.chapters) {
  $parts = @()
  $lines = @()
  $t = $LeadIn

  $lead = Join-Path $tmp "$($chapter.id)-lead.wav"
  & ffmpeg -hide_banner -loglevel error -y -f lavfi -i "anullsrc=r=48000:cl=mono" -t $LeadIn -c:a pcm_s16le $lead
  $parts += $lead

  $i = 0
  foreach ($line in $chapter.lines) {
    $wav = Join-Path $tmp ("{0}-{1:d2}.wav" -f $chapter.id, $i)
    $synth.SetOutputToWaveFile($wav, $format)
    $synth.Speak($line.text)
    $synth.SetOutputToNull()
    $dur = Get-Duration $wav
    $lines += [pscustomobject]@{
      index   = $i
      text    = $line.text
      caption = $line.caption
      start   = [math]::Round($t, 3)
      end     = [math]::Round($t + $dur, 3)
      duration = [math]::Round($dur, 3)
    }
    $t += $dur
    $parts += $wav

    $gap = [double]$line.pauseAfter
    if ($gap -gt 0) {
      $sil = Join-Path $tmp ("{0}-gap{1:d2}.wav" -f $chapter.id, $i)
      & ffmpeg -hide_banner -loglevel error -y -f lavfi -i "anullsrc=r=48000:cl=mono" -t $gap -c:a pcm_s16le $sil
      $parts += $sil
      $t += $gap
    }
    $i++
    $totalLines++
  }

  $tail = Join-Path $tmp "$($chapter.id)-tail.wav"
  & ffmpeg -hide_banner -loglevel error -y -f lavfi -i "anullsrc=r=48000:cl=mono" -t $TailPad -c:a pcm_s16le $tail
  $parts += $tail
  $t += $TailPad

  $listPath = Join-Path $tmp "$($chapter.id)-list.txt"
  ($parts | ForEach-Object { "file '" + ($_ -replace '\\', '/') + "'" }) | Set-Content -Path $listPath -Encoding ASCII
  $chapterWav = Join-Path $outDir "$($chapter.id).wav"
  & ffmpeg -hide_banner -loglevel error -y -f concat -safe 0 -i $listPath -c copy $chapterWav

  $declared = [math]::Round($t, 3)
  $actual = [math]::Round((Get-Duration $chapterWav), 3)

  $chapters += [pscustomobject]@{
    id       = $chapter.id
    title    = $chapter.title
    start    = [math]::Round($cursor, 3)
    duration = $actual
    declared = $declared
    lines    = $lines
  }
  $cursor += $actual
  Write-Output ("{0}  vo={1,6:N2}s  declared={2,6:N2}s  start={3,7:N2}s" -f $chapter.id, $actual, $declared, ($cursor - $actual))
}

$manifest = [pscustomobject]@{
  voice     = $Voice
  rate      = $Rate
  leadIn    = $LeadIn
  tailPad   = $TailPad
  total     = [math]::Round($cursor, 3)
  lineCount = $totalLines
  chapters  = $chapters
}
$manifestPath = Join-Path $outDir "timing.json"
$manifest | ConvertTo-Json -Depth 8 | Set-Content -Path $manifestPath -Encoding UTF8
Write-Output ("TOTAL {0:N2}s  lines={1}  -> {2}" -f $cursor, $totalLines, $manifestPath)

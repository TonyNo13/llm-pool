# 重启 llm-pool 网关：杀掉 8790 监听进程（DSH 插件会自动拉起新实例），然后轮询 /healthz。
$ErrorActionPreference = 'Stop'
$conns = Get-NetTCPConnection -LocalPort 8790 -State Listen -ErrorAction SilentlyContinue
if ($conns) {
  $proc = Get-Process -Id $conns.OwningProcess -ErrorAction SilentlyContinue
  if ($proc) {
    Write-Output ("killing PID {0} {1}" -f $proc.Id, $proc.ProcessName)
    Stop-Process -Id $proc.Id -Force
  } else {
    Write-Output "listener owned by inaccessible pid, skipping kill"
  }
} else {
  Write-Output "no listener on 8790"
}

$ok = $false
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 1
  try {
    $r = Invoke-WebRequest -Uri 'http://127.0.0.1:8790/healthz' -TimeoutSec 3 -UseBasicParsing
    if ($r.StatusCode -eq 200) { $ok = $true; Write-Output ("healthz OK after {0}s" -f ($i + 1)); break }
  } catch {
    Write-Output ("wait {0}s: {1}" -f ($i + 1), $_.Exception.Message)
  }
}
if (-not $ok) { Write-Output "healthz FAILED"; exit 1 }

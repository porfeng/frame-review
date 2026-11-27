param(
    [int]$Port = 8765
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $Root

$PythonPath = Join-Path $Root '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $PythonPath)) {
    Write-Host '[Frame] 未检测到 .venv Python 环境。' -ForegroundColor Red
    Write-Host '[Frame] 请先双击运行「一键安装.bat」完成环境初始化。' -ForegroundColor Yellow
    exit 1
}

# Check if port is already bound before starting uvicorn
try {
    $tcp = New-Object System.Net.Sockets.TcpClient
    $iar = $tcp.BeginConnect('127.0.0.1', $Port, $null, $null)
    if ($iar.AsyncWaitHandle.WaitOne(250, $false) -and $tcp.Connected) {
        $tcp.Close()
        Write-Host "[Frame] 端口 $Port 已被占用（Frame 服务可能已经在另一个窗口运行）。" -ForegroundColor Yellow
        Write-Host "请直接打开浏览器访问：http://127.0.0.1:$Port" -ForegroundColor Green
        Write-Host "如需重启新版，请先关闭之前开着的 Frame 黑色服务窗口，再重新双击「启动评审.bat」。" -ForegroundColor Cyan
        exit 0
    }
    $tcp.Close()
} catch {
    # Port is free
}

Write-Host '==================================================' -ForegroundColor Cyan
Write-Host '  Frame 图片评审工作台' -ForegroundColor Green
Write-Host "  访问地址：http://127.0.0.1:$Port" -ForegroundColor Green
Write-Host '  保持此窗口运行；关闭窗口将停止服务。' -ForegroundColor Gray
Write-Host '  原图始终只读，模型按需加载。' -ForegroundColor Gray
Write-Host '==================================================' -ForegroundColor Cyan
Write-Host ''

& $PythonPath -m backend.app.cli serve --port $Port
exit $LASTEXITCODE

param(
    [ValidateSet('', 'external', 'quick', 'full')]
    [string]$Mode = '',
    [switch]$Mirror,
    [switch]$SkipModels,
    [switch]$SkipFrontend
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $Root

Write-Host "项目目录：$Root" -ForegroundColor Cyan

# 1. Detect Python 3.10 - 3.12
$PythonCmd = $null
foreach ($candidate in @('py -3.12', 'py -3.11', 'py -3.10', 'python')) {
    try {
        $parts = $candidate -split ' '
        $ver = if ($parts.Count -gt 1) { & $parts[0] $parts[1] --version 2>&1 } else { & $parts[0] --version 2>&1 }
        if ($LASTEXITCODE -eq 0 -and $ver -match 'Python 3\.(10|11|12|13)') {
            $PythonCmd = $candidate
            Write-Host "检测到 Python：$ver ($candidate)" -ForegroundColor Green
            break
        }
    } catch {}
}
if (-not $PythonCmd) {
    throw "未检测到 Python 3.10–3.12。请先安装 Python 3.12（https://www.python.org/downloads/），勾选 Add Python to PATH 后重试。"
}

# 2. Detect NVIDIA GPU
$HasNvidia = $false
$GpuInfo = '未检测到 NVIDIA 独显'
if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
    try {
        $smi = (& nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>$null | Select-Object -First 1)
        if ($smi) {
            $HasNvidia = $true
            $GpuInfo = $smi.Trim()
        }
    } catch {}
}
Write-Host "硬件检测：$GpuInfo" -ForegroundColor Cyan

# 3. Choose install profile interactively if not passed
if (-not $Mode) {
    Write-Host ""
    Write-Host "请选择安装档位：" -ForegroundColor Yellow
    Write-Host "  [1] 外部 Agent / 纯手动模式（无需显卡、无需 PyTorch、2分钟装完）"
    Write-Host "  [2] 本地快速评分推荐档（安装 PyTorch + TOPIQ + Q-ReAlign Mini + AP V2.5，推荐显存 >= 6GB）"
    Write-Host "  [3] 完整本地 GPU 模式（在 [2] 基础上可选下载 Qwen3.5 点评 + FrameLite 裁剪）"
    $defaultChoice = if ($HasNvidia) { '2' } else { '1' }
    $pick = Read-Host "输入数字 [1/2/3]（默认 $defaultChoice）"
    if (-not $pick) { $pick = $defaultChoice }
    $Mode = switch ($pick.Trim()) {
        '1' { 'external' }
        '3' { 'full' }
        default { 'quick' }
    }
}

$UseMirror = $Mirror.IsPresent
if (-not $UseMirror -and $Mode -ne 'external' -and -not $SkipModels) {
    $mPick = Read-Host "模型下载是否使用国内镜像 hf-mirror.com？[Y/n]（默认 Y）"
    if (-not $mPick -or $mPick.Trim().ToLower() -ne 'n') { $UseMirror = $true }
}

function Assert-LastExit([string]$StepName) {
    if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) {
        Write-Host "`n[错误] 步骤失败：$StepName（退出码 $LASTEXITCODE）" -ForegroundColor Red
        Write-Host "请检查上方报错信息后重试，安装未完成。" -ForegroundColor Red
        exit $LASTEXITCODE
    }
}

# 4. Create .venv (auto-prefer uv for 5-10x faster installs when available)
$UseUv = [bool](Get-Command uv -ErrorAction SilentlyContinue)
$VenvPython = Join-Path $Root '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $VenvPython)) {
    Write-Host "`n正在创建虚拟环境 .venv ..." -ForegroundColor Cyan
    if ($UseUv) {
        & uv venv .venv
        Assert-LastExit "创建虚拟环境 (.venv)"
    } else {
        $parts = $PythonCmd -split ' '
        if ($parts.Count -gt 1) {
            & $parts[0] $parts[1] -m venv .venv
        } else {
            & $parts[0] -m venv .venv
        }
        Assert-LastExit "创建虚拟环境 (.venv)"
    }
    if (-not (Test-Path -LiteralPath $VenvPython)) {
        Write-Host "`n[错误] 虚拟环境创建后未找到 $VenvPython" -ForegroundColor Red
        exit 1
    }
}

if ($UseUv) {
    Write-Host "检测到 uv，将使用极速依赖安装模式。" -ForegroundColor Green
} else {
    Write-Host "升级 pip ..." -ForegroundColor Cyan
    & $VenvPython -m pip install --upgrade pip
    Assert-LastExit "升级 pip"
}

function Install-PyPkgs([string[]]$PipArgs, [string]$Label) {
    if ($UseUv) {
        & uv pip install --python $VenvPython @PipArgs
    } else {
        & $VenvPython -m pip install @PipArgs
    }
    Assert-LastExit "安装 Python 依赖：$Label"
}

# 5. Install Python dependencies
if ($Mode -eq 'external') {
    Write-Host "`n正在安装核心依赖（requirements-core.txt）..." -ForegroundColor Cyan
    Install-PyPkgs @('-r', 'requirements-core.txt') 'requirements-core.txt'
} else {
    if ($HasNvidia) {
        Write-Host "`n正在安装 CUDA 12.4 版 PyTorch（支持 RTX 20/30/40/50 系列）..." -ForegroundColor Cyan
        Install-PyPkgs @('torch==2.6.0', 'torchvision==0.21.0', 'torchaudio==2.6.0', '--index-url', 'https://download.pytorch.org/whl/cu124') 'PyTorch CUDA 12.4'
    } else {
        Write-Host "`n未检测到 NVIDIA 独显，正在安装 CPU 版 PyTorch ..." -ForegroundColor Yellow
        Install-PyPkgs @('torch==2.6.0', 'torchvision==0.21.0', 'torchaudio==2.6.0', '--index-url', 'https://download.pytorch.org/whl/cpu') 'PyTorch CPU'
    }
    Write-Host "正在安装本地评分依赖（requirements-runtime.txt）..." -ForegroundColor Cyan
    Install-PyPkgs @('-r', 'requirements-runtime.txt') 'requirements-runtime.txt'
}

# 6. Initialize default settings.json only if not present (UTF-8 WITHOUT BOM!)
$SettingsPath = Join-Path $Root 'runtime\settings.json'
if (-not (Test-Path -LiteralPath $SettingsPath)) {
    New-Item -ItemType Directory -Path (Split-Path -Parent $SettingsPath) -Force | Out-Null
    $usageMode = if ($Mode -eq 'external') { 'external' } elseif ($HasNvidia) { 'local' } else { 'cpu' }
    $device = if ($HasNvidia -and $Mode -ne 'external') { 'cuda' } else { 'cpu' }
    $jsonText = @{
        usage_mode = $usageMode
        device = $device
        default_quick_aesthetic_models = @('qrealign')
        default_quick_qrealign_size = 'mini'
    } | ConvertTo-Json
    [System.IO.File]::WriteAllText($SettingsPath, $jsonText, [System.Text.UTF8Encoding]::new($false))
    Write-Host "已初始化 runtime/settings.json（模式：$usageMode，设备：$device）" -ForegroundColor Green
}

# 7. Build frontend if dist/index.html is missing
$DistIndex = Join-Path $Root 'frontend\dist\index.html'
if (-not $SkipFrontend -and -not (Test-Path -LiteralPath $DistIndex)) {
    if (Get-Command npm -ErrorAction SilentlyContinue) {
        Write-Host "`n未检测到前端构建产物，正在安装前端依赖并构建 ..." -ForegroundColor Cyan
        Push-Location (Join-Path $Root 'frontend')
        try {
            & npm install
            Assert-LastExit "安装前端依赖 (npm install)"
            & npm run build
            Assert-LastExit "构建前端产物 (npm run build)"
        } finally {
            Pop-Location
        }
        if (-not (Test-Path -LiteralPath $DistIndex)) {
            Write-Host "`n[错误] 前端构建完成但未生成 frontend\dist\index.html，安装未完成。" -ForegroundColor Red
            exit 1
        }
    } else {
        Write-Host "`n[错误] 缺少前端构建产物（frontend\dist\index.html），且本机未检测到 Node.js / npm。" -ForegroundColor Red
        Write-Host "解决方法（二选一）：" -ForegroundColor Yellow
        Write-Host "  1. 下载带预构建前端的官方 Release 压缩包（免装 Node.js）；" -ForegroundColor Yellow
        Write-Host "  2. 安装 Node.js 20+（https://nodejs.org）后重新运行「一键安装.bat」。" -ForegroundColor Yellow
        exit 1
    }
}

# 8. Optional explicit model download
if ($Mode -ne 'external' -and -not $SkipModels) {
    $presetArg = if ($Mode -eq 'full') { 'full' } else { 'quick' }
    $dlArgs = @('tools/download_models.py', '--preset', $presetArg)
    if ($UseMirror) { $dlArgs += '--mirror' }
    Write-Host "`n开始按所选档位（$presetArg）下载模型权重到 runtime/models/ ..." -ForegroundColor Cyan
    & $VenvPython @dlArgs
    Assert-LastExit "下载模型权重 ($presetArg)"
}

Write-Host "`n==================================================" -ForegroundColor Green
Write-Host "  安装完成！双击「启动评审.bat」即可启动：" -ForegroundColor Green
Write-Host "  http://127.0.0.1:8765" -ForegroundColor Green
Write-Host "==================================================" -ForegroundColor Green

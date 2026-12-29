; Inno Setup 7 (x64). The build script verifies the exact files in Payload.
#ifndef Payload
  #error Use deploy/build_installer.py
#endif
#if GetFileVersion(Payload + "\RoamDeck.exe") != Version + ".0"
  #error Unexpected RoamDeck.exe version
#endif
#define Product "漫游终端 RoamDeck"
#define WebViewClient "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
#ifdef TestRoot
  #define AppKey "RoamDeck.InstallTest"
  #define RunningMutex "local.neko.relay.validation-sim"
  #define Destination TestRoot + "\安装目录"
  #define DesktopLinks TestRoot + "\桌面"
  #define MenuLinks TestRoot + "\开始菜单"
  #define StartupKey "Software\RoamDeck.InstallTest.Launch"
  #define StartupPrefs TestRoot + "\startup.bin"
#else
  #define AppKey "RoamDeck.Desktop"
  #define RunningMutex "local.neko.relay-sim"
  #define Destination "{localappdata}\Programs\RoamDeck"
  #define DesktopLinks "{userdesktop}"
  #define MenuLinks "{userprograms}"
  #define StartupKey "Software\Microsoft\Windows\CurrentVersion\Run"
  #define StartupPrefs "{localappdata}\NekoCodexMobile\startup.bin"
#endif

[Setup]
AppId={#AppKey}
AppName={#Product}
AppVersion={#Version}
AppVerName={#Product} v{#Version}
AppPublisher=RoamDeck
VersionInfoVersion={#Version}.0
VersionInfoDescription={#Product} 安装程序
VersionInfoProductName={#Product}
#ifdef PatchFiles
OutputBaseFilename=RoamDeck-v{#Version}-Patch-x64
ExtraDiskSpaceRequired={#PayloadSize}
#else
OutputBaseFilename=RoamDeck-v{#Version}-Setup-x64
#endif
SetupIconFile=..\desktop\src-tauri\icons\icon.ico
SetupArchitecture=x64
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
PrivilegesRequired=lowest
DefaultDirName={#Destination}
UsePreviousAppDir=no
UsePreviousPrivileges=no
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=no
DisableWelcomePage=yes
WizardStyle=modern dynamic
WizardSmallImageFile=..\desktop\src-tauri\icons\icon.png
Compression=lzma2
SolidCompression=yes
UninstallDisplayName={#Product}
UninstallDisplayIcon={app}\RoamDeck.exe
AppMutex={#RunningMutex}
SetupMutex={#AppKey}.Installer
CloseApplications=no
RestartApplications=no

[Languages]
Name: "zhCN"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[LangOptions]
DialogFontName=Source Han Sans CN
DialogFontSize=9
WelcomeFontName=Source Han Sans CN

[Messages]
SetupWindowTitle=%1 安装程序
WizardReady=安装漫游终端
ReadyLabel1=仅为当前 Windows 用户安装，或更新已有的安装版。
ReadyLabel2b=点击「安装」继续。请先保存工作并退出正在运行的漫游终端。
FinishedHeadingLabel=漫游终端已安装
FinishedLabel=从桌面或开始菜单打开「漫游终端 RoamDeck」。%n%n如需手机访问，请在程序中开启直连。首次从便携版迁移时，请核对原有的防火墙规则。
ConfirmUninstall=卸载 %1 及其快捷方式？设置、证书和已授权的浏览器将保留。%n%n如需撤销网络放行，请先在漫游终端中关闭直连并撤销对应规则。
UninstalledAll=已卸载 %1。个人设置和设备授权已保留。

[Files]
#ifdef PatchFiles
#include PatchFiles
#else
Source: "{#Payload}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs

[Icons]
Name: "{#MenuLinks}\{#Product}"; Filename: "{app}\RoamDeck.exe"; WorkingDir: "{app}"
Name: "{#DesktopLinks}\{#Product}"; Filename: "{app}\RoamDeck.exe"; WorkingDir: "{app}"
#endif

[Run]
Filename: "{app}\RoamDeck.exe"; WorkingDir: "{app}"; Description: "打开漫游终端"; Flags: postinstall nowait skipifsilent; Check: not SharedUpdate

[Code]
var
  OriginalAppHash: String;
  InstallationStarted, InstallationComplete: Boolean;

#ifdef PatchFiles
#include "incremental.iss"
#endif

function SharedUpdate: Boolean;
begin
  Result := (ExpandConstant('{param:ROAMDECKUPDATE|0}') = '1') and
            (ExpandConstant('{param:ROAMDECKSHARED|0}') = '1');
end;

procedure OpenApp(Args: String; Recovery: Boolean);
var Code, I: Integer;
    Dir: String;
begin
  Dir := ExpandConstant('{#Destination}');
  for I := 1 to 15 do begin
    if not CheckForMutexes('{#RunningMutex}') then Break;
    Sleep(100);
  end;
  if CheckForMutexes('{#RunningMutex}') then Exit;
#ifdef TestRoot
  { Never invoke the real shared desktop from an isolated installer test. }
  if Args = '' then Args := 'normal';
  if Recovery then Args := 'recovered ' + Args;
  SaveStringToFile('{#TestRoot}\restore-test.txt', Args + #13#10, True);
#else
  if not Exec(Dir + '\RoamDeck.exe', Args, Dir,
              SW_SHOWNORMAL, ewNoWait, Code) then
    SuppressibleMsgBox('请从桌面重新打开漫游终端。', mbError, MB_OK, IDOK);
#endif
end;

function ResumeArgs: String;
begin
  Result := '';
  if ExpandConstant('{param:ROAMDECKLOGON|0}') = '1' then Result := '--autostart';
end;

function ResumeUpdate: Boolean;
begin
  Result := ExpandConstant('{param:ROAMDECKUPDATE|0}') = '1';
#ifndef PatchFiles
  Result := Result and ((ExpandConstant('{param:ROAMDECKREOPEN|0}') = '1') or (ResumeArgs <> ''));
#endif
end;

{ Only an explicit, successful full update may request a one-time shared launch. }
procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then begin
    InstallationStarted := True;
#ifdef PatchFiles
    ApplyPatch;
#endif
  end;
  if CurStep = ssPostInstall then begin
    InstallationComplete := True;
#ifdef PatchFiles
    PatchComplete := True;
    UnlockApp;
#endif
  end;
  if CurStep <> ssDone then Exit;
  if SharedUpdate then OpenApp('--restore-shared-once', False)
  else if ResumeUpdate then OpenApp(ResumeArgs, False);
end;

procedure DeinitializeSetup;
var OK: Boolean;
    App: String;
begin
  if InstallationComplete then Exit;
  OK := not InstallationStarted;
#ifdef PatchFiles
  OK := RollBackPatch;
  UnlockApp;
  if not OK then
    SuppressibleMsgBox('未能恢复全部文件。请用完整安装包修复漫游终端。', mbError, MB_OK, IDOK);
#endif
  if OK and (OriginalAppHash <> '') then begin
    App := ExpandConstant('{#Destination}\RoamDeck.exe');
    if FileExists(App) and (GetSHA256OfFile(App) = OriginalAppHash) then
      OpenApp(ResumeArgs, True);
  end;
end;

{ During in-app handoff the verified installer may start before Tauri exits.
  Keep both AppMutex and the independent running-process check in force. }
function InitializeSetup: Boolean;
var I: Integer;
    App: String;
begin
#ifdef PatchFiles
  if ExpandConstant('{param:ROAMDECKSHARED|0}') <> '0' then begin
    Result := False;
    Exit;
  end;
#endif
  Result := True;
  if ExpandConstant('{param:ROAMDECKUPDATE|0}') <> '1' then Exit;
  App := ExpandConstant('{#Destination}\RoamDeck.exe');
  if (ResumeUpdate or SharedUpdate) and FileExists(App) then OriginalAppHash := GetSHA256OfFile(App);
  for I := 1 to 100 do begin
    if not CheckForMutexes('{#RunningMutex}') then Exit;
    Sleep(100);
  end;
end;

function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo,
  MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
begin
#ifdef PatchFiles
  Result := '{#Product}  ·  v{#Version} 增量更新' + NewLine + ExpandConstant('{app}') +
    NewLine + NewLine + '请先退出漫游终端。Codex 和共享任务可以继续运行。' + NewLine +
    '只替换有变化的程序文件，保留本机设置、证书和已信任的浏览器。';
#else
  Result := '{#Product}  ·  v{#Version}' + NewLine + ExpandConstant('{app}') +
    NewLine + NewLine + '在桌面和开始菜单创建快捷方式。' + NewLine +
    '沿用本机设置、证书和已信任的浏览器。' + NewLine +
    '安装时不会开启外网直连，也不会修改防火墙。';
#endif
end;

function HasWebView(Root: Integer): Boolean;
var V: String;
begin
  Result := RegQueryStringValue(Root, 'Software\Microsoft\EdgeUpdate\Clients\{#WebViewClient}', 'pv', V)
    and (V <> '') and (V <> '0.0.0.0');
end;

{ The shared Codex launcher can outlive the window. Never terminate it. }
function BusyMessage(Dir: String; AllowShared: Boolean): String;
var Locator, Service, Processes, Image: Variant;
    I: Integer;
    Path: String;
begin
  Result := '';
  if not DirExists(Dir) then Exit;
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Service := Locator.ConnectServer('.', 'root\CIMV2');
    Processes := Service.ExecQuery('SELECT ExecutablePath, CommandLine FROM Win32_Process WHERE ' +
      'Name=''python.exe'' OR Name=''pythonw.exe'' OR Name=''RoamDeck.exe''');
    for I := 0 to Processes.Count - 1 do begin
      Image := Processes.ItemIndex(I).ExecutablePath;
      if not VarIsNull(Image) then begin
        Path := Image;
        if Pos(Lowercase(AddBackslash(Dir)), Lowercase(Path)) = 1 then begin
#ifdef PatchFiles
          if AllowShared then begin
            if IsSharedHelper(Dir, Path, Processes.ItemIndex(I).CommandLine) then Continue;
            Result := '漫游终端或其他程序还在使用安装目录。请退出漫游终端后重试。Codex 可继续运行。';
            Exit;
          end;
#endif
          Result := '漫游终端或其共享后台仍在运行。请等任务结束，退出共享启动的 Codex 和漫游终端后重试。';
          Exit;
        end;
      end;
    end;
  except
    Result := '无法核对漫游终端的运行状态。请确认系统管理服务正常后重试。';
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var Dir: String;
    Installed, Target: Int64;
    I: Integer;
begin
  Dir := ExpandConstant('{app}');
  if CompareText(Dir, ExpandConstant('{#Destination}')) <> 0 then begin
    Result := '请使用当前用户的默认安装位置。';
    Exit;
  end;
  if not (HasWebView(HKLM32) or HasWebView(HKCU32) or HasWebView(HKCU64)) then begin
    Result := '需要 Microsoft Edge WebView2 运行时。请安装后重试。' + #13#10 +
      'https://developer.microsoft.com/microsoft-edge/webview2/';
    Exit;
  end;
#ifdef PatchFiles
  Result := BusyMessage(Dir, True);
#else
  Result := BusyMessage(Dir, False);
#endif
  { The helper can outlive the window mutex. Each WMI scan can take seconds
    on a busy machine, so give the helper time to exit between two retries. }
  if (ExpandConstant('{param:ROAMDECKUPDATE|0}') = '1') and (Result <> '') then begin
    for I := 1 to 2 do begin
      Sleep(1500 * I);
#ifdef PatchFiles
      Result := BusyMessage(Dir, True);
#else
      Result := BusyMessage(Dir, False);
#endif
      if Result = '' then Break;
    end;
  end;
  if Result <> '' then Exit;
  if FileExists(Dir + '\RoamDeck.exe') then begin
    if not GetPackedVersion(Dir + '\RoamDeck.exe', Installed) or
       not StrToVersion('{#Version}.0', Target) or
       (ComparePackedVersion(Installed, Target) > 0) then
      Result := '无法确认现有版本或已安装更新版本。已保留原程序。';
  end;
#ifdef PatchFiles
  if Result = '' then begin
    if not FileExists(Dir + '\RoamDeck.exe') or (ComparePackedVersion(Installed, Target) >= 0) then
      Result := '增量包只能升级已有的较早安装版。'
    else
      Result := PreparePatch(Dir);
  end;
#endif
end;

function InitializeUninstall: Boolean;
var Problem: String;
begin
  Problem := BusyMessage(ExpandConstant('{app}'), False);
  Result := Problem = '';
  if not Result then SuppressibleMsgBox(Problem, mbError, MB_OK, IDOK);
end;

{ Never touch sign-in settings during upgrade or repair. Remove only our
  own exact command during uninstall. Preserve passwords, TLS and devices. }
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var Command: String;
begin
  if CurUninstallStep <> usPostUninstall then Exit;
  if RegQueryStringValue(HKCU, '{#StartupKey}', 'RoamDeck', Command) and
     (CompareText(Command, ExpandConstant('"{app}\RoamDeck.exe" --autostart')) = 0) then
    RegDeleteValue(HKCU, '{#StartupKey}', 'RoamDeck');
  DeleteFile(ExpandConstant('{#StartupPrefs}'));
end;

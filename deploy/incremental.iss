{ A patch never contains the interpreter, launchers or any of their imports. }
var
  Plan, Original: TArrayOfString;
  Changed: array of Boolean;
  Prepared, PatchStarted, PatchComplete: Boolean;
  PreviousListHash: String;
  InstanceLock: THandle;

function IsSharedHelper(Dir, Image: String; Command: Variant): Boolean;
var Cmd, Launch, Server: String;
begin
  Result := False;
  if VarIsNull(Command) then Exit;
  Cmd := Trim(Command);
  Launch := Dir + '\bridge\shared_desktop.py';
  Server := Dir + '\bridge\server_host.py';
  if CompareText(Image, Dir + '\runtime\python.exe') = 0 then begin
    if Copy(Cmd, Length(Cmd)-11, 12) = ' --automatic' then
      SetLength(Cmd, Length(Cmd)-12);
    Result := (CompareText(Cmd, Image + ' -I -B ' + Launch) = 0) or
              (CompareText(Cmd, '"' + Image + '" -I -B "' + Launch + '"') = 0);
  end else if CompareText(Image, Dir + '\runtime\pythonw.exe') = 0 then
    Result := (CompareText(Cmd, '"' + Image + '" -I -B -S "' + Server + '"') = 0) or
              (CompareText(Cmd, Image + ' -I -B -S "' + Server + '"') = 0);
end;

function CreateInstanceLock(Security: NativeInt; Owner: Boolean; Name: String): THandle;
  external 'CreateMutexW@kernel32.dll stdcall';
function CloseInstanceLock(Handle: THandle): Boolean;
  external 'CloseHandle@kernel32.dll stdcall';

procedure UnlockApp;
begin
  if InstanceLock <> 0 then begin
    CloseInstanceLock(InstanceLock);
    InstanceLock := 0;
  end;
end;

function TargetPath(I: Integer): String;
begin
  Result := Copy(Plan[I], 68, MaxInt);
  StringChangeEx(Result, '/', '\', True);
  Result := ExpandConstant('{app}\') + Result;
end;

function Attributes(Path: String): Cardinal;
  external 'GetFileAttributesW@kernel32.dll stdcall';

function MoveFileEx(OldPath, NewPath: String; Flags: Cardinal): Boolean;
  external 'MoveFileExW@kernel32.dll stdcall';

function RegularPath(Path, Dir: String): Boolean;
begin
  Result := False;
  repeat
    if (Attributes(Path) and $400) <> 0 then Exit;
    if CompareText(Path, Dir) = 0 then Break;
    Path := ExtractFileDir(Path);
    if Length(Path) < Length(Dir) then Exit;
  until False;
  Result := True;
end;

function BackupPath(I: Integer): String;
begin
  Result := ExpandConstant('{tmp}\original-') + IntToStr(I);
end;

function Matches(Path, Hash: String): Boolean;
begin
  Result := FileExists(Path) and (CompareText(GetSHA256OfFile(Path), Hash) = 0);
end;

function ReplaceVerified(Source, Path, Hash: String): Boolean;
var Temp: String;
    I: Integer;
begin
  Result := False;
  if not RegularPath(ExtractFileDir(Path), ExpandConstant('{app}')) then Exit;
  if (Attributes(Path) <> $FFFFFFFF) and ((Attributes(Path) and $400) <> 0) then Exit;
  Temp := Path + '.' + ExtractFileName(ExpandConstant('{tmp}')) + '.tmp';
  if not CopyFile(Source, Temp, True) then Exit;
  try
    { Same-volume atomic replace. Never schedule file operations for boot. }
    if not Matches(Temp, Hash) then Exit;
    for I := 0 to 6 do begin
      Result := MoveFileEx(Temp, Path, 9);
      if Result then Break;
      Sleep(250);
    end;
  finally
    if FileExists(Temp) then DeleteFile(Temp);
  end;
end;

function PreparePatch(Dir: String): String;
var I: Integer;
    List, Path, Expected, Registered: String;
begin
  Prepared := False;
  Result := '此安装与增量包不兼容。请重新打开漫游终端，检查完整更新。Codex 未退出。';
  try
    if not RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#AppKey}_is1',
       'InstallLocation', Registered) or (CompareText(RemoveBackslashUnlessRoot(Registered), Dir) <> 0) then Exit;
    List := Dir + '\SHA256SUMS.txt';
    if not RegularPath(List, Dir) or not LoadStringsFromFile(List, Original) then Exit;
    PreviousListHash := GetSHA256OfFile(List);
    Path := ExpandConstant('{tmp}\PatchPlan.txt');
    if not FileExists(Path) then begin
      ExtractTemporaryFile('PatchPlan.txt');
      ExtractTemporaryFiles('{tmp}\patch-*');
    end;
    if not Matches(Path, '{#PlanHash}') or not LoadStringsFromFile(Path, Plan) or
       (GetArrayLength(Original) <> GetArrayLength(Plan)) then Exit;
    SetArrayLength(Changed, GetArrayLength(Plan));
    for I := 0 to GetArrayLength(Plan)-1 do begin
      { Only the embedded, hash-checked plan supplies a relative path. }
      Path := TargetPath(I);
      Expected := Copy(Original[I], 1, 64);
      if (Copy(Plan[I], 66, MaxInt) <> Copy(Original[I], 65, MaxInt)) or
         not RegularPath(Path, Dir) or not Matches(Path, Expected) then Exit;
      Changed[I] := CompareText(Expected, Copy(Plan[I], 2, 64)) <> 0;
      if Changed[I] and (Plan[I][1] <> '+') then Exit;
    end;
    Result := '无法备份原文件。请检查可用空间，重新打开漫游终端后重试。';
    for I := 0 to GetArrayLength(Plan)-1 do
      if Changed[I] then
        if not CopyFile(TargetPath(I), BackupPath(I), False) or
           not Matches(BackupPath(I), Copy(Original[I], 1, 64)) then Exit;
    if not CopyFile(List, BackupPath(-1), False) or not Matches(BackupPath(-1), PreviousListHash) then Exit;
    Prepared := True;
    Result := '';
  except
    Result := '增量更新核对失败。请重新打开漫游终端并检查更新。';
  end;
end;

function InstallFiles: Boolean;
var I: Integer;
    Path: String;
begin
  Result := False;
  Path := ExpandConstant('{app}\SHA256SUMS.txt');
  if not Matches(Path, PreviousListHash) then Exit;
  for I := 0 to GetArrayLength(Plan)-1 do
    if Changed[I] then begin
      if not Matches(TargetPath(I), Copy(Original[I], 1, 64)) or
         not ReplaceVerified(ExpandConstant('{tmp}\patch-') + IntToStr(I),
                             TargetPath(I), Copy(Plan[I], 2, 64)) then Exit;
    end;
  if not ReplaceVerified(ExpandConstant('{tmp}\patch-list'), Path, '{#TargetHash}') then Exit;
  for I := 0 to GetArrayLength(Plan)-1 do
    if not Matches(TargetPath(I), Copy(Plan[I], 2, 64)) then Exit;
#ifdef TestRoot
  if FileExists('{#TestRoot}\simulate-failure') then begin
    DeleteFile(ExpandConstant('{app}\SHA256SUMS.txt'));
    Exit;
  end;
#endif
  Result := Matches(Path, '{#TargetHash}');
end;

procedure ApplyPatch;
var OK: Boolean;
begin
  { Abort from ssInstall stops Setup before it changes the registration.
    Abort from a per-file AfterInstall callback would not stop Setup. }
  if not Prepared then Abort;
  { Reserve Tauri's single-instance name during the transaction. A second
    shortcut launch must not load a partially updated bridge. }
  InstanceLock := CreateInstanceLock(0, False, '{#RunningMutex}');
  if (InstanceLock = 0) or (DLLGetLastError = 183) then begin
    UnlockApp;
    Abort;
  end;
  PatchStarted := True;
  try
    OK := InstallFiles;
  except
    OK := False;
  end;
  if not OK then Abort;
end;

function RestoreOriginal(I: Integer; Path, Hash: String): Boolean;
begin
  try
    Result := Matches(Path, Hash) or (ReplaceVerified(BackupPath(I), Path, Hash) and Matches(Path, Hash));
  except
    Result := False;
  end;
end;

function RollBackPatch: Boolean;
var I: Integer;
begin
  Result := True;
  if not Prepared or not PatchStarted or PatchComplete then Exit;
  for I := 0 to GetArrayLength(Plan)-1 do
    if Changed[I] then
      if not RestoreOriginal(I, TargetPath(I), Copy(Original[I], 1, 64)) then Result := False;
  if not RestoreOriginal(-1, ExpandConstant('{app}\SHA256SUMS.txt'), PreviousListHash) then Result := False;
end;

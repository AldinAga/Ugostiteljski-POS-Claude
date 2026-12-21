#ifndef AppVersion
  #error AppVersion is required
#endif
#ifndef CloudApiUrl
  #error CloudApiUrl is required
#endif
#ifndef AdminWebUrl
  #error AdminWebUrl is required
#endif
#ifndef StageDir
  #error StageDir is required
#endif

; Prefill of the "Centralni Admin" wizard step (build.mjs passes the build's UGPOS_CENTRAL_ADMIN_URL).
#ifndef CentralAdminUrl
  #define CentralAdminUrl "https://admin.ald1n.com"
#endif

#define GatewayRoot "UgostiteljskiPOS\Gateway"
#define ServiceId "UgostiteljskiPOS-Gateway"
#define GatewayPort "13100"

[Setup]
AppId={{7E3F5E77-62D5-4C9F-A365-5C92D81E45A1}
AppName=Ugostiteljski POS Gateway
AppVersion={#AppVersion}
AppPublisher=Ald1n
AppPublisherURL=https://ald1n.com
DefaultDirName={autopf}\UgostiteljskiPOS Gateway
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir=out
OutputBaseFilename=UgostiteljskiPOS-Gateway-Setup
SetupLogging=yes
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=Ugostiteljski POS Gateway
#ifdef SignToolName
SignTool={#SignToolName}
SignedUninstaller=yes
#endif

[Languages]
Name: "sr"; MessagesFile: "compiler:Default.isl,SerbianLatin.isl"

[Messages]
sr.WelcomeLabel2=Ovaj računar postaje lokalni server vašeg lokala. Kase i kuhinja rade preko njega i kad nestane interneta.

[Files]
; Keep the temporary pre-flight payload first so solid compression does not make extraction slow.
Source: "{#StageDir}\node\node.exe"; DestName: "preflight-node.exe"; Flags: dontcopy noencryption
Source: "{#StageDir}\preflight\package.json"; DestName: "preflight-package.json"; Flags: dontcopy noencryption
Source: "{#StageDir}\preflight\installer\preflight.js"; DestName: "preflight.js"; Flags: dontcopy noencryption
Source: "{#StageDir}\preflight\installer\constants.js"; DestName: "preflight-constants.js"; Flags: dontcopy noencryption
Source: "{#StageDir}\preflight\components\lan-urls.js"; DestName: "preflight-lan-urls.js"; Flags: dontcopy noencryption
Source: "{#StageDir}\node\*"; DestDir: "{app}\node"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\service\*"; DestDir: "{app}\service"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "stalna-adresa.html"; DestDir: "{app}\uputstvo"; Flags: ignoreversion
; Admin-run copy of configure.js (it imports siblings under dist\ and needs package.json for "type": "module").
; The data root is writable by LocalService (self-update writes installs\), so admin must never execute from there.
Source: "{#StageDir}\app\dist\*"; DestDir: "{app}\installer\dist"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\app\package.json"; DestDir: "{app}\installer"; Flags: ignoreversion
Source: "{#StageDir}\app\*"; DestDir: "{commonappdata}\{#GatewayRoot}\installs\{#AppVersion}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Code]
const
  ServiceName = '{#ServiceId}';
  GatewayUrl = 'http://127.0.0.1:{#GatewayPort}/';
  SetupStatusUrl = 'http://127.0.0.1:{#GatewayPort}/api/setup-status';
  StickerUrl = 'http://127.0.0.1:{#GatewayPort}/nalepnica';

var
  PreflightPage: TWizardPage;
  PreflightMemo: TNewMemo;
  PreflightStatusLabel: TNewStaticText;
  PreflightRetryButton: TNewButton;
  PreflightAddresses: TStringList;
  PreflightHasErrors: Boolean;
  PreflightHasRun: Boolean;
  PreflightFilesReady: Boolean;
  UpgradeDetected: Boolean;

  CentralAdminPage: TInputQueryWizardPage;

  AddressPage: TWizardPage;
  AddressLabel: TNewStaticText;
  AddressHelpButton: TNewButton;

  LinkPage: TWizardPage;
  LinkInstructionsLabel: TNewStaticText;
  LinkStatusLabel: TNewStaticText;
  LinkCheckButton: TNewButton;
  LinkOpened: Boolean;

  FinishAddressLabel: TNewStaticText;
  StickerButton: TNewButton;
  AdminButton: TNewButton;

  ConfigureFailed: Boolean;
  ConfigureFailureText: String;
  InstallCompleted: Boolean;
  ServiceStoppedByUs: Boolean;
  ServiceExePath: String;
  DeleteDataOnUninstall: Boolean;

function GatewayRootDir: String;
begin
  Result := ExpandConstant('{commonappdata}\{#GatewayRoot}');
end;

function InstallLogPath: String;
begin
  Result := GatewayRootDir + '\logs\install.log';
end;

function SetupLogPath: String;
begin
  Result := ExpandConstant('{log}');
  if Result = '' then
    Result := ExpandConstant('{tmp}') + '\Setup Log.txt';
end;

function QuoteArg(const Value: String): String;
begin
  Result := '"' + Value + '"';
end;

function FirstAddress: String;
begin
  if (PreflightAddresses <> nil) and (PreflightAddresses.Count > 0) then
    Result := PreflightAddresses[0]
  else
    Result := GatewayUrl;
end;

function IsProductionBuild: Boolean;
begin
#ifdef ProductionBuild
  Result := True;
#else
  Result := False;
#endif
end;

function EndsWithText(const Value, Suffix: String): Boolean;
begin
  Result := (Length(Value) >= Length(Suffix)) and
    (Copy(Value, Length(Value) - Length(Suffix) + 1, Length(Suffix)) = Suffix);
end;

// Same rules as centralAdminUrlProblem in installer/build.mjs and src/installer/configure.ts
// (configure.js re-checks the value, which also covers /VERYSILENT runs). '' means acceptable.
function CentralAdminUrlProblem(const Value: String): String;
var
  Url, Rest, Host, Numeric, Octet1, Octet2: String;
  P, A, B: Integer;
  AllDigits: Boolean;
begin
  Result := '';
  Url := Trim(Value);
  while EndsWithText(Url, '/') do
    Url := Copy(Url, 1, Length(Url) - 1);

  if Lowercase(Copy(Url, 1, 8)) = 'https://' then
    Rest := Copy(Url, 9, Length(Url))
  else if (not IsProductionBuild) and (Lowercase(Copy(Url, 1, 7)) = 'http://') then
    Rest := Copy(Url, 8, Length(Url))
  else
  begin
    if IsProductionBuild then
      Result := 'Adresa mora počinjati sa https://'
    else
      Result := 'Adresa mora počinjati sa http:// ili https://';
    exit;
  end;

  if (Rest = '') or (Pos(' ', Rest) > 0) then
  begin
    Result := 'Upišite ispravnu adresu.';
    exit;
  end;
  if Pos('@', Rest) > 0 then
  begin
    Result := 'Adresa ne sme sadržati korisničko ime ni lozinku.';
    exit;
  end;
  if (Pos('/', Rest) > 0) or (Pos('?', Rest) > 0) or (Pos('#', Rest) > 0) then
  begin
    Result := 'Upišite samo adresu, bez putanje (na primer https://admin.ald1n.com).';
    exit;
  end;
  if not IsProductionBuild then
    exit;

  Host := Lowercase(Rest);
  if Pos('[', Host) > 0 then
  begin
    Result := 'Upišite ime domena, ne IPv6 adresu.';
    exit;
  end;
  P := Pos(':', Host);
  if P > 0 then
    Host := Copy(Host, 1, P - 1);

  Numeric := Host;
  AllDigits := Numeric <> '';
  for P := 1 to Length(Numeric) do
    if not (((Numeric[P] >= '0') and (Numeric[P] <= '9')) or (Numeric[P] = '.')) then
      AllDigits := False;
  P := Pos('.', Numeric);
  if AllDigits and (P > 0) then
  begin
    // A dotted number: refuse private, loopback and link-local ranges.
    Octet1 := Copy(Numeric, 1, P - 1);
    Numeric := Copy(Numeric, P + 1, Length(Numeric));
    P := Pos('.', Numeric);
    if P > 0 then
      Octet2 := Copy(Numeric, 1, P - 1)
    else
      Octet2 := Numeric;
    A := StrToIntDef(Octet1, -1);
    B := StrToIntDef(Octet2, -1);
    if (A = 0) or (A = 10) or (A = 127) or ((A = 169) and (B = 254)) or
       ((A = 172) and (B >= 16) and (B <= 31)) or ((A = 192) and (B = 168)) then
      Result := 'Adresa ne sme biti iz lokalne mreže.';
    exit;
  end;

  if Pos('.', Host) = 0 then
    Result := 'Upišite pun naziv domena (na primer admin.ald1n.com).'
  else if (Pos('.stg.', '.' + Host + '.') > 0) or (Pos('.staging.', '.' + Host + '.') > 0) then
    Result := 'To je adresa probnog (staging) okruženja. Setup za produkciju je ne prihvata.'
  else if EndsWithText(Host, '.local') or EndsWithText(Host, '.lan') or
          EndsWithText(Host, '.internal') or EndsWithText(Host, '.localhost') then
    Result := 'Adresa ne sme biti ime iz lokalne mreže.';
end;

// CENTRAL_ADMIN_URL of an installed gateway ('' when there is no .env or no such line).
function ExistingCentralAdminUrl: String;
var
  Lines: TArrayOfString;
  I: Integer;
  Line: String;
begin
  Result := '';
  if not LoadStringsFromFile(GatewayRootDir + '\.env', Lines) then
    exit;
  for I := 0 to GetArrayLength(Lines) - 1 do
  begin
    Line := Trim(Lines[I]);
    if (I = 0) and (Copy(Line, 1, 3) = #$EF#$BB#$BF) then
      Line := Copy(Line, 4, Length(Line));
    if Copy(Line, 1, 7) = 'export ' then
      Line := Trim(Copy(Line, 8, Length(Line)));
    if Copy(Line, 1, 18) = 'CENTRAL_ADMIN_URL=' then
    begin
      Result := Trim(Copy(Line, 19, Length(Line)));
      if (Length(Result) >= 2) and (Result[1] = '''') and (Result[Length(Result)] = '''') then
        Result := Copy(Result, 2, Length(Result) - 2);
      exit;
    end;
  end;
end;

function ServiceExists: Boolean;
var
  ResultCode: Integer;
begin
  ResultCode := -1;
  Result := Exec(
    ExpandConstant('{sys}\sc.exe'),
    'query ' + QuoteArg(ServiceName),
    '',
    SW_HIDE,
    ewWaitUntilTerminated,
    ResultCode
  ) and (ResultCode = 0);
end;

procedure SetPreflightFailure(const Reason: String);
begin
  PreflightHasErrors := True;
  PreflightMemo.Lines.Text :=
    '✗ ' + Reason + #13#10 +
    'Dnevnik instalacije: ' + SetupLogPath;
  PreflightStatusLabel.Caption := 'Provera nije uspela. Otklonite problem i izaberite „Proveri ponovo“.';
  PreflightStatusLabel.Font.Color := clRed;
  Log('Pre-flight failure: ' + Reason);
end;

function CopyPreflightFile(const ExtractedName, Destination: String): Boolean;
begin
  ExtractTemporaryFile(ExtractedName);
  Result := CopyFile(ExpandConstant('{tmp}\') + ExtractedName, Destination, False);
end;

function PreparePreflightFiles: Boolean;
var
  BaseDir: String;
begin
  if PreflightFilesReady then
  begin
    Result := True;
    exit;
  end;

  Result := False;
  BaseDir := ExpandConstant('{tmp}\gateway-preflight');
  try
    if not ForceDirectories(BaseDir + '\installer') then
      exit;
    if not ForceDirectories(BaseDir + '\components') then
      exit;

    ExtractTemporaryFile('preflight-node.exe');
    if not CopyPreflightFile('preflight-package.json', BaseDir + '\package.json') then
      exit;
    if not CopyPreflightFile('preflight.js', BaseDir + '\installer\preflight.js') then
      exit;
    if not CopyPreflightFile('preflight-constants.js', BaseDir + '\installer\constants.js') then
      exit;
    if not CopyPreflightFile('preflight-lan-urls.js', BaseDir + '\components\lan-urls.js') then
      exit;

    PreflightFilesReady := True;
    Result := True;
  except
    Log('Pre-flight extraction failed: ' + GetExceptionMessage);
  end;
end;

function ParseCheckLine(
  const Line: String;
  var Level, Title, Fix: String
): Boolean;
var
  FirstTab, SecondTab: Integer;
  Rest: String;
begin
  Result := False;
  FirstTab := Pos(#9, Line);
  if FirstTab = 0 then
    exit;

  Level := Copy(Line, 1, FirstTab - 1);
  Rest := Copy(Line, FirstTab + 1, Length(Line));
  SecondTab := Pos(#9, Rest);
  if SecondTab = 0 then
    exit;

  Title := Copy(Rest, 1, SecondTab - 1);
  Fix := Copy(Rest, SecondTab + 1, Length(Rest));
  Result :=
    ((Level = 'ok') or (Level = 'error') or (Level = 'warn')) and
    (Title <> '') and (Pos(#9, Fix) = 0);
end;

function ParsePreflightFile(const FileName: String): Boolean;
var
  Lines: TArrayOfString;
  I, TabAt: Integer;
  Line, Level, Title, Fix, SymbolText, DisplayLine: String;
  SeenCheck: Boolean;
begin
  Result := False;
  if not LoadStringsFromFile(FileName, Lines) then
    exit;
  if GetArrayLength(Lines) = 0 then
    exit;

  PreflightMemo.Lines.Clear;
  PreflightAddresses.Clear;
  PreflightHasErrors := False;
  SeenCheck := False;

  for I := 0 to GetArrayLength(Lines) - 1 do
  begin
    Line := Lines[I];
    if I = 0 then
    begin
      // LoadStringsFromFile may leave a UTF-8 BOM in the first line.
      if (Length(Line) > 0) and (Ord(Line[1]) = $FEFF) then
        Line := Copy(Line, 2, Length(Line))
      else if Copy(Line, 1, 3) = #$EF#$BB#$BF then
        Line := Copy(Line, 4, Length(Line));
    end;
    if Line = '' then
      Continue;

    if Copy(Line, 1, 5) = 'addr' + #9 then
    begin
      TabAt := Pos(#9, Line);
      if (TabAt = 0) or (Copy(Line, TabAt + 1, Length(Line)) = '') then
        exit;
      PreflightAddresses.Add(Copy(Line, TabAt + 1, Length(Line)));
    end
    else
    begin
      if not ParseCheckLine(Line, Level, Title, Fix) then
        exit;

      SeenCheck := True;
      if Level = 'ok' then
        SymbolText := '✓'
      else if Level = 'warn' then
        SymbolText := '!'
      else
      begin
        SymbolText := '✗';
        PreflightHasErrors := True;
      end;

      DisplayLine := SymbolText + ' ' + Title;
      if Fix <> '' then
        DisplayLine := DisplayLine + #13#10 + '    ' + Fix;
      PreflightMemo.Lines.Add(DisplayLine);
      PreflightMemo.Lines.Add('');
    end;
  end;

  if not SeenCheck then
    exit;
  Result := True;
end;

procedure RunPreflight;
var
  NodePath, ScriptPath, OutputPath, Params: String;
  ResultCode: Integer;
begin
  ResultCode := -1;
  PreflightHasRun := True;
  PreflightHasErrors := True;
  PreflightStatusLabel.Caption := 'Provera je u toku…';
  PreflightStatusLabel.Font.Color := clWindowText;
  PreflightMemo.Lines.Text := 'Sačekajte dok proveravamo računar, mrežu i vezu sa oblakom.';
  WizardForm.NextButton.Enabled := False;

  try
    if not PreparePreflightFiles then
    begin
      SetPreflightFailure('Datoteke za proveru nisu mogle da se raspakuju.');
      exit;
    end;

    NodePath := ExpandConstant('{tmp}\preflight-node.exe');
    ScriptPath := ExpandConstant('{tmp}\gateway-preflight\installer\preflight.js');
    OutputPath := ExpandConstant('{tmp}\preflight.txt');
    DeleteFile(OutputPath);

    UpgradeDetected := ServiceExists;
    Params := QuoteArg(ScriptPath) +
      ' --cloud ' + QuoteArg('{#CloudApiUrl}') +
      ' --out ' + QuoteArg(OutputPath);
    if UpgradeDetected then
      Params := Params + ' --upgrade';

    Log('Running pre-flight checks. Output file: ' + OutputPath);
    if not Exec(NodePath, Params, '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    begin
      SetPreflightFailure('Provera nije mogla da se pokrene (kod ' + IntToStr(ResultCode) + ').');
      exit;
    end;
    if ResultCode <> 0 then
    begin
      SetPreflightFailure('Provera nije mogla da se pokrene (kod ' + IntToStr(ResultCode) + ').');
      exit;
    end;
    if not FileExists(OutputPath) then
    begin
      SetPreflightFailure('Provera nije napravila datoteku sa rezultatima.');
      exit;
    end;
    if not ParsePreflightFile(OutputPath) then
    begin
      SetPreflightFailure('Datoteka sa rezultatima provere je neispravna ili oštećena.');
      exit;
    end;

    if PreflightHasErrors then
    begin
      PreflightStatusLabel.Caption := 'Jedna ili više provera nisu prošle.';
      PreflightStatusLabel.Font.Color := clRed;
    end
    else
    begin
      PreflightStatusLabel.Caption := 'Računar je spreman. Upozorenja ne blokiraju instalaciju.';
      PreflightStatusLabel.Font.Color := clGreen;
    end;
  except
    SetPreflightFailure('Provera je prekinuta: ' + GetExceptionMessage);
  end;

  WizardForm.NextButton.Enabled := True;
end;

procedure PreflightRetryButtonClick(Sender: TObject);
begin
  RunPreflight;
end;

procedure OpenWithOriginalUser(const FileName, Params: String);
var
  ErrorCode: Integer;
begin
  ErrorCode := -1;
  if not ShellExecAsOriginalUser('', FileName, Params, '', SW_SHOWNORMAL, ewNoWait, ErrorCode) then
    MsgBox(
      'Nije moguće otvoriti traženu stranu (kod ' + IntToStr(ErrorCode) + ').',
      mbError,
      MB_OK
    );
end;

procedure OpenBrowserApp(const Url: String);
var
  ErrorCode: Integer;
begin
  ErrorCode := -1;
  if not ShellExecAsOriginalUser(
    '',
    'msedge.exe',
    '--app=' + QuoteArg(Url),
    '',
    SW_SHOWNORMAL,
    ewNoWait,
    ErrorCode
  ) then
    OpenWithOriginalUser(Url, '');
end;

procedure AddressHelpButtonClick(Sender: TObject);
begin
  OpenWithOriginalUser(ExpandConstant('{app}\uputstvo\stalna-adresa.html'), '');
end;

procedure StickerButtonClick(Sender: TObject);
begin
  OpenBrowserApp(StickerUrl);
end;

procedure AdminButtonClick(Sender: TObject);
begin
  OpenWithOriginalUser('{#AdminWebUrl}/locations/connect', '');
end;

function JsonStringValue(const Json, Name: String): String;
var
  Key, Ch: String;
  I: Integer;
begin
  Result := '';
  Key := '"' + Name + '"';
  I := Pos(Key, Json);
  if I = 0 then
    exit;
  I := I + Length(Key);
  while (I <= Length(Json)) and ((Json[I] = ' ') or (Json[I] = #9)) do
    I := I + 1;
  if (I > Length(Json)) or (Json[I] <> ':') then
    exit;
  I := I + 1;
  while (I <= Length(Json)) and ((Json[I] = ' ') or (Json[I] = #9)) do
    I := I + 1;
  if (I > Length(Json)) or (Json[I] <> '"') then
    exit;
  I := I + 1;

  while I <= Length(Json) do
  begin
    Ch := Json[I];
    if Ch = '"' then
      exit;
    if (Ch = '\') and (I < Length(Json)) then
    begin
      I := I + 1;
      Ch := Json[I];
      if Ch = 'n' then
        Result := Result + ' '
      else if Ch = 'r' then
        Result := Result + ' '
      else if Ch = 't' then
        Result := Result + ' '
      else
        Result := Result + Ch;
    end
    else
      Result := Result + Ch;
    I := I + 1;
  end;
end;

procedure CheckLinkStatus;
var
  Http: Variant;
  Status: Integer;
  Body, RestaurantName, LocationName: String;
begin
  LinkStatusLabel.Font.Color := clWindowText;
  LinkStatusLabel.Caption := 'Proveravamo vezu…';
  LinkCheckButton.Enabled := False;
  try
    Http := CreateOleObject('WinHttp.WinHttpRequest.5.1');
    Http.SetTimeouts(5000, 5000, 5000, 5000);
    Http.Open('GET', SetupStatusUrl, False);
    Http.Send();
    Status := Http.Status;
    Body := Http.ResponseText;

    if (Status >= 200) and (Status < 300) and (Pos('"linked":true', Body) > 0) then
    begin
      RestaurantName := JsonStringValue(Body, 'restaurantName');
      LocationName := JsonStringValue(Body, 'locationName');
      if RestaurantName = '' then
        RestaurantName := 'restoran';
      if LocationName = '' then
        LocationName := 'lokacija';
      LinkStatusLabel.Caption := 'Povezan sa: ' + RestaurantName + ' — ' + LocationName;
      LinkStatusLabel.Font.Color := clGreen;
    end
    else
    begin
      LinkStatusLabel.Caption :=
        'Još nije povezan — možete i kasnije na ' + FirstAddress;
      LinkStatusLabel.Font.Color := clWindowText;
    end;
  except
    LinkStatusLabel.Caption :=
      'Gateway trenutno ne odgovara. Pokušajte ponovo; možete ga povezati i kasnije na ' +
      FirstAddress;
    LinkStatusLabel.Font.Color := clRed;
    Log('Setup status request failed: ' + GetExceptionMessage);
  end;
  LinkCheckButton.Enabled := True;
end;

procedure LinkCheckButtonClick(Sender: TObject);
begin
  CheckLinkStatus;
end;

// A stale file from an earlier run must never be shown as this run's reason.
procedure ClearInstallerError;
begin
  DeleteFile(GatewayRootDir + '\logs\install-last-error.txt');
end;

function ReadInstallerError(const Fallback: String): String;
var
  Lines: TArrayOfString;
  ErrorFile: String;
begin
  Result := Fallback;
  ErrorFile := GatewayRootDir + '\logs\install-last-error.txt';
  if not FileExists(ErrorFile) then
    exit;

  if LoadStringsFromFile(ErrorFile, Lines) and
    (GetArrayLength(Lines) > 0) and (Lines[0] <> '') then
    Result := Lines[0];
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  ServiceExe: String;
begin
  Result := '';
  NeedsRestart := False;
  ResultCode := -1;
  UpgradeDetected := ServiceExists;
  if not UpgradeDetected then
    exit;

  ServiceExe := ExpandConstant('{app}\service\{#ServiceId}.exe');
  ServiceExePath := ServiceExe;
  if not FileExists(ServiceExe) then
  begin
    // Leftover of a failed install; configure re-registers the service.
    Log('Service is registered but ' + ServiceExe + ' is missing; nothing to stop.');
    exit;
  end;

  // Same codes as configure.ts STOP_OK: 0 stopped, 1060 not installed, 1062 not started.
  if not Exec(ServiceExe, 'stop', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) or
    ((ResultCode <> 0) and (ResultCode <> 1060) and (ResultCode <> 1062)) then
  begin
    Result :=
      'Postojeća gateway usluga nije mogla da se zaustavi (kod ' +
      IntToStr(ResultCode) + ').' + #13#10 +
      'Dnevnik instalacije: ' + SetupLogPath;
    Log(Result);
    exit;
  end;
  ServiceStoppedByUs := ResultCode = 0;
end;

procedure ExitProcess(ExitCode: Cardinal); external 'ExitProcess@kernel32.dll stdcall';

// Cancelled or failed after PrepareToInstall stopped a running service: bring it back.
procedure RestartPreviousServiceIfNeeded;
var
  ResultCode: Integer;
begin
  if ServiceStoppedByUs and not InstallCompleted and (ServiceExePath <> '') then
  begin
    ServiceStoppedByUs := False;
    ResultCode := -1;
    if Exec(ServiceExePath, 'start', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
      Log('Restarted the previous gateway service after an unfinished install (code ' +
        IntToStr(ResultCode) + ').')
    else
      Log('Could not restart the previous gateway service (code ' + IntToStr(ResultCode) + ').');
  end;
end;

procedure RunConfigure;
var
  NodePath, ScriptPath, Params, Fallback: String;
  ResultCode: Integer;
begin
  ResultCode := -1;
  ConfigureFailed := True;
  NodePath := ExpandConstant('{app}\node\node.exe');
  ScriptPath := ExpandConstant('{app}\installer\dist\installer\configure.js');
  Params := QuoteArg(ScriptPath) +
    ' --app ' + QuoteArg(ExpandConstant('{app}')) +
    ' --root ' + QuoteArg(GatewayRootDir) +
    ' --version ' + QuoteArg('{#AppVersion}');
  if UpgradeDetected then
    Params := Params + ' --upgrade';
  // An address already in .env is kept; configure.js applies the typed one only when there is none.
  if ExistingCentralAdminUrl = '' then
  begin
    Params := Params + ' --central-admin-url ' + QuoteArg(Trim(CentralAdminPage.Values[0]));
    if IsProductionBuild then
      Params := Params + ' --production';
  end;

  Log('Running gateway configure step. Details: ' + InstallLogPath);
  ClearInstallerError;
  if not Exec(NodePath, Params, GatewayRootDir, SW_HIDE, ewWaitUntilTerminated, ResultCode) or
    (ResultCode <> 0) then
  begin
    Fallback := 'Konfiguracija gateway-a nije uspela (kod ' + IntToStr(ResultCode) + ').';
    ConfigureFailureText := ReadInstallerError(Fallback) + #13#10 +
      'Dnevnik instalacije: ' + InstallLogPath;
    Log(ConfigureFailureText);
    MsgBox(ConfigureFailureText, mbError, MB_OK);
    // Measured in Windows Sandbox (2026-12-08): RaiseException here only logged "CurStepChanged raised
    // an exception" and Setup ended with exit code 0 and no service. Leave explicitly, after bringing
    // the previous service back, so /VERYSILENT callers see a non-zero code (4 = fatal error during install).
    RestartPreviousServiceIfNeeded;
    ExitProcess(4);
  end;

  ConfigureFailed := False;
  ConfigureFailureText := '';
  InstallCompleted := True;
end;

procedure UpdateAddressPage;
begin
  if ConfigureFailed then
  begin
    AddressLabel.Caption :=
      'Instalacija nije završena.' + #13#10#13#10 + ConfigureFailureText;
    AddressLabel.Font.Color := clRed;
    AddressHelpButton.Visible := False;
  end
  else
  begin
    AddressLabel.Caption :=
      'Adresa gateway-a:' + #13#10 + FirstAddress + #13#10#13#10 +
      'Ruter treba da „rezerviše“ ovu adresu za ovaj računar.' + #13#10 +
      'Instalaciju možete završiti i bez ovog koraka.';
    AddressLabel.Font.Color := clWindowText;
    AddressHelpButton.Visible := True;
  end;
end;

procedure UpdateFinishedPage;
begin
  // A configure failure raises in RunConfigure and aborts Setup, so this page only ever shows success.
  WizardForm.FinishedHeadingLabel.Caption := 'Gateway je spreman';
  WizardForm.FinishedLabel.Caption :=
    'Gateway radi kao Windows usluga i automatski se pokreće sa računarom.';
  WizardForm.FinishedLabel.Font.Color := clWindowText;
  FinishAddressLabel.Caption := 'Adresa za kase i kuhinju: ' + FirstAddress;
  FinishAddressLabel.Visible := True;
  StickerButton.Visible := True;
  AdminButton.Visible := True;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if (CurPageID = PreflightPage.ID) and not PreflightHasRun then
    RunPreflight
  else if CurPageID = AddressPage.ID then
    UpdateAddressPage
  else if CurPageID = LinkPage.ID then
  begin
    if not LinkOpened then
    begin
      LinkOpened := True;
      OpenBrowserApp(GatewayUrl);
    end;
    CheckLinkStatus;
  end
  else if CurPageID = wpFinished then
    UpdateFinishedPage;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  UrlProblem: String;
begin
  Result := True;
  if CurPageID = CentralAdminPage.ID then
  begin
    UrlProblem := CentralAdminUrlProblem(CentralAdminPage.Values[0]);
    if UrlProblem <> '' then
    begin
      MsgBox(UrlProblem, mbError, MB_OK);
      Result := False;
    end;
  end;
  if CurPageID = PreflightPage.ID then
  begin
    if not PreflightHasRun then
      RunPreflight;
    if PreflightHasErrors then
    begin
      MsgBox(
        'Instalacija ne može da se nastavi dok sve obavezne provere ne prođu.' +
        '' + #13#10 + 'Dnevnik instalacije: ' + SetupLogPath,
        mbError,
        MB_OK
      );
      Result := False;
    end;
  end;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := (ConfigureFailed and (PageID = LinkPage.ID)) or
    ((PageID = CentralAdminPage.ID) and (ExistingCentralAdminUrl <> ''));
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    RunConfigure;
end;

procedure InitializeWizard;
begin
  PreflightAddresses := TStringList.Create;
  PreflightHasErrors := True;
  ConfigureFailed := False;

  PreflightPage := CreateCustomPage(
    wpWelcome,
    'Provera računara',
    'Pre instalacije proveravamo Windows, disk, mrežu, oblak i port {#GatewayPort}.'
  );

  PreflightStatusLabel := TNewStaticText.Create(PreflightPage);
  PreflightStatusLabel.Parent := PreflightPage.Surface;
  PreflightStatusLabel.SetBounds(0, 0, PreflightPage.SurfaceWidth, ScaleY(32));
  PreflightStatusLabel.WordWrap := True;

  PreflightMemo := TNewMemo.Create(PreflightPage);
  PreflightMemo.Parent := PreflightPage.Surface;
  PreflightMemo.SetBounds(
    0,
    ScaleY(36),
    PreflightPage.SurfaceWidth,
    PreflightPage.SurfaceHeight - ScaleY(78)
  );
  PreflightMemo.ReadOnly := True;
  PreflightMemo.ScrollBars := ssVertical;
  PreflightMemo.WordWrap := True;

  PreflightRetryButton := TNewButton.Create(PreflightPage);
  PreflightRetryButton.Parent := PreflightPage.Surface;
  PreflightRetryButton.Caption := 'Proveri ponovo';
  PreflightRetryButton.SetBounds(
    0,
    PreflightPage.SurfaceHeight - ScaleY(34),
    ScaleX(120),
    ScaleY(26)
  );
  PreflightRetryButton.OnClick := @PreflightRetryButtonClick;

  // One field. /CentralAdminUrl=<url> on the command line overrides the prefill (silent installs).
  CentralAdminPage := CreateInputQueryPage(
    PreflightPage.ID,
    'Centralni Admin',
    'Adresa Centralnog Admina',
    'Gateway od njega dobija licencu. Ako niste dobili drugu adresu, ostavite podrazumevanu.'
  );
  CentralAdminPage.Add('Adresa:', False);
  CentralAdminPage.Values[0] := ExpandConstant('{param:CentralAdminUrl|}');
  if CentralAdminPage.Values[0] = '' then
    CentralAdminPage.Values[0] := '{#CentralAdminUrl}';

  AddressPage := CreateCustomPage(
    wpInfoAfter,
    'Stalna adresa',
    'Sačuvajte adresu koju će koristiti kase i kuhinjski ekrani.'
  );
  AddressLabel := TNewStaticText.Create(AddressPage);
  AddressLabel.Parent := AddressPage.Surface;
  AddressLabel.SetBounds(0, 0, AddressPage.SurfaceWidth, ScaleY(150));
  AddressLabel.WordWrap := True;
  AddressHelpButton := TNewButton.Create(AddressPage);
  AddressHelpButton.Parent := AddressPage.Surface;
  AddressHelpButton.Caption := 'Pokaži mi kako';
  AddressHelpButton.SetBounds(0, ScaleY(160), ScaleX(120), ScaleY(26));
  AddressHelpButton.OnClick := @AddressHelpButtonClick;

  LinkPage := CreateCustomPage(
    AddressPage.ID,
    'Poveži sa lokalom',
    'Gateway možete povezati sada ili kasnije.'
  );
  LinkInstructionsLabel := TNewStaticText.Create(LinkPage);
  LinkInstructionsLabel.Parent := LinkPage.Surface;
  LinkInstructionsLabel.Caption :=
    'Na računaru ili telefonu otvorite Upravljanje lokalom → Povezivanje restorana → ' +
    'Dodaj gateway i upišite kod iz prozora gateway-a.';
  LinkInstructionsLabel.SetBounds(0, 0, LinkPage.SurfaceWidth, ScaleY(92));
  LinkInstructionsLabel.WordWrap := True;
  LinkStatusLabel := TNewStaticText.Create(LinkPage);
  LinkStatusLabel.Parent := LinkPage.Surface;
  LinkStatusLabel.SetBounds(0, ScaleY(105), LinkPage.SurfaceWidth, ScaleY(72));
  LinkStatusLabel.WordWrap := True;
  LinkCheckButton := TNewButton.Create(LinkPage);
  LinkCheckButton.Parent := LinkPage.Surface;
  LinkCheckButton.Caption := 'Proveri vezu';
  LinkCheckButton.SetBounds(0, ScaleY(190), ScaleX(110), ScaleY(26));
  LinkCheckButton.OnClick := @LinkCheckButtonClick;

  FinishAddressLabel := TNewStaticText.Create(WizardForm);
  FinishAddressLabel.Parent := WizardForm.FinishedPage;
  FinishAddressLabel.SetBounds(
    WizardForm.FinishedLabel.Left,
    WizardForm.FinishedLabel.Top + ScaleY(58),
    WizardForm.FinishedLabel.Width,
    ScaleY(42)
  );
  FinishAddressLabel.WordWrap := True;

  StickerButton := TNewButton.Create(WizardForm);
  StickerButton.Parent := WizardForm.FinishedPage;
  StickerButton.Caption := 'Odštampaj nalepnicu';
  StickerButton.SetBounds(
    WizardForm.FinishedLabel.Left,
    WizardForm.FinishedLabel.Top + ScaleY(110),
    ScaleX(145),
    ScaleY(28)
  );
  StickerButton.OnClick := @StickerButtonClick;

  AdminButton := TNewButton.Create(WizardForm);
  AdminButton.Parent := WizardForm.FinishedPage;
  AdminButton.Caption := 'Otvori Upravljanje lokalom';
  AdminButton.SetBounds(
    WizardForm.FinishedLabel.Left + ScaleX(155),
    WizardForm.FinishedLabel.Top + ScaleY(110),
    ScaleX(180),
    ScaleY(28)
  );
  AdminButton.OnClick := @AdminButtonClick;
end;

procedure DeinitializeSetup;
begin
  RestartPreviousServiceIfNeeded;
  if PreflightAddresses <> nil then
    PreflightAddresses.Free;
end;

// Uninstall runs the Program Files copy of configure.js, never anything under the LocalService-writable data root.
function FindUninstallConfigureScript: String;
begin
  Result := ExpandConstant('{app}\installer\dist\installer\configure.js');
end;

function RunUninstallConfigure(var FailureText: String): Boolean;
var
  NodePath, ScriptPath, Params, Fallback: String;
  ResultCode: Integer;
begin
  ResultCode := -1;
  NodePath := ExpandConstant('{app}\node\node.exe');
  ScriptPath := FindUninstallConfigureScript;
  Params := QuoteArg(ScriptPath) +
    ' --uninstall --app ' + QuoteArg(ExpandConstant('{app}')) +
    ' --root ' + QuoteArg(GatewayRootDir);

  ClearInstallerError;
  Result := Exec(NodePath, Params, GatewayRootDir, SW_HIDE, ewWaitUntilTerminated, ResultCode) and
    (ResultCode = 0);
  if not Result then
  begin
    Fallback := 'Uklanjanje gateway usluge nije uspelo (kod ' + IntToStr(ResultCode) + ').';
    FailureText := ReadInstallerError(Fallback) + #13#10 +
      'Dnevnik: ' + InstallLogPath;
    Log(FailureText);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  FailureText, CurrentPath, InstallsPath: String;
begin
  if CurUninstallStep = usUninstall then
  begin
    DeleteDataOnUninstall := False;
    if not UninstallSilent then
      DeleteDataOnUninstall := MsgBox(
        'Obrisati i podatke lokala (baza, veza sa oblakom)? Ovo se ne može poništiti.',
        mbConfirmation,
        MB_YESNO or MB_DEFBUTTON2
      ) = IDYES;

    if not RunUninstallConfigure(FailureText) then
    begin
      MsgBox(FailureText, mbError, MB_OK);
      ExitProcess(1);
    end;
  end
  else if CurUninstallStep = usPostUninstall then
  begin
    CurrentPath := GatewayRootDir + '\current';
    InstallsPath := GatewayRootDir + '\installs';

    if DirExists(CurrentPath) and not RemoveDir(CurrentPath) then
    begin
      FailureText :=
        'Veza „current“ nije mogla da se ukloni. Instalirane verzije nisu obrisane.' +
        '' + #13#10 + 'Dnevnik: ' + InstallLogPath;
      MsgBox(FailureText, mbError, MB_OK);
      ExitProcess(1);
    end;

    if DirExists(InstallsPath) and not DelTree(InstallsPath, True, True, True) then
    begin
      FailureText :=
        'Instalirane verzije gateway-a nisu mogle da se obrišu.' +
        '' + #13#10 + 'Dnevnik: ' + InstallLogPath;
      MsgBox(FailureText, mbError, MB_OK);
      ExitProcess(1);
    end;

    if DeleteDataOnUninstall and DirExists(GatewayRootDir) and
      not DelTree(GatewayRootDir, True, True, True) then
    begin
      FailureText :=
        'Podaci lokala nisu mogli u potpunosti da se obrišu.' +
        '' + #13#10 + 'Dnevnik: ' + InstallLogPath;
      MsgBox(FailureText, mbError, MB_OK);
      ExitProcess(1);
    end;
  end;
end;

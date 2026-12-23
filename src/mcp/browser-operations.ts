import type {
  Tabs,
  BrowserTarget,
  BrowserDiscovery,
  SeePageInput,
  SeePageResult,
  ReloadTabInput,
  CloseTabsInput,
  CloseTabsResult,
  FindTextInput,
  FindTextResult,
  ActionPageResult,
  ClickInput,
  DragInput,
  ScrollInput,
  SeekVideoInput,
  SeekVideoResult,
  InspectVideoInput,
  InspectVideoResult,
  SampleVideoInput,
  SampleVideoResult,
  OpenLinkInput,
  NavigateTabInput,
  NavigateTabResult,
  WriteInput,
  WriteFieldsInput,
  WriteFieldsResult,
  ClickPointsInput,
  ClickSequenceInput,
  ClickPointsResult,
  PressKeyInput,
  RunStepsInput,
  RunStepsResult,
  PreparedUploadFileInput,
  PageView,
} from '../browser-bridge/index.ts';
import type { FileBytesInput, FileUploadDeclaration } from '../files/index.ts';
import type { ActivityControl } from '../monitor/index.ts';

export interface BrowserOperations {
  readonly claimMonitorInvitation: () => Promise<{
    readonly offered: boolean;
    readonly control: ActivityControl | null;
  }>;
  readonly closeTabs: (
    input: CloseTabsInput & BrowserTarget,
  ) => Promise<CloseTabsResult>;
  readonly seePage: (
    input: SeePageInput & BrowserTarget,
  ) => Promise<SeePageResult>;
  readonly reloadTab: (
    input: ReloadTabInput & BrowserTarget,
  ) => Promise<PageView>;
  readonly findText: (
    input: FindTextInput & BrowserTarget,
  ) => Promise<FindTextResult>;
  readonly click: (
    input: ClickInput & BrowserTarget,
  ) => Promise<ActionPageResult>;
  readonly drag: (input: DragInput & BrowserTarget) => Promise<PageView>;
  readonly scroll: (input: ScrollInput & BrowserTarget) => Promise<PageView>;
  readonly seekVideo: (
    input: SeekVideoInput & BrowserTarget,
  ) => Promise<SeekVideoResult>;
  readonly inspectVideo: (
    input: InspectVideoInput & BrowserTarget,
  ) => Promise<InspectVideoResult>;
  readonly sampleVideo: (
    input: SampleVideoInput & BrowserTarget,
  ) => Promise<SampleVideoResult>;
  readonly openLink: (input: OpenLinkInput & BrowserTarget) => Promise<number>;
  readonly navigateTab: (
    input: NavigateTabInput & BrowserTarget,
  ) => Promise<NavigateTabResult>;
  readonly write: (
    input: WriteInput & BrowserTarget,
  ) => Promise<ActionPageResult>;
  readonly writeFields: (
    input: WriteFieldsInput & BrowserTarget,
  ) => Promise<WriteFieldsResult>;
  readonly clickPoints: (
    input: ClickPointsInput & BrowserTarget,
  ) => Promise<ClickPointsResult>;
  readonly clickSequence: (
    input: ClickSequenceInput & BrowserTarget,
  ) => Promise<ClickPointsResult>;
  readonly pressKey: (
    input: PressKeyInput & BrowserTarget,
  ) => Promise<ActionPageResult>;
  readonly runSteps: (
    input: RunStepsInput & BrowserTarget,
  ) => Promise<RunStepsResult>;
  readonly uploadFile: (
    input: PreparedUploadFileInput & BrowserTarget,
  ) => Promise<PageView>;
  readonly prepareFileUpload: (file: FileUploadDeclaration) => Promise<{
    readonly file_ref: string;
    readonly upload_url: string;
    readonly expires_at: number;
  }>;
  readonly takeUploadedFile: (file_ref: string) => Promise<FileBytesInput>;
  readonly settleUploadedFile: (
    file_ref: string,
    sent: boolean,
  ) => Promise<void>;
}

export interface BrowserDiscoveryOperations {
  readonly browsers: () => Promise<BrowserDiscovery>;
  readonly tabs: (input: BrowserTarget) => Promise<Tabs>;
}

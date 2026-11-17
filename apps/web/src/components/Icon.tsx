import type { CSSProperties } from 'react';
import Activity from '@carbon/icons-react/es/Activity';
import WarningAltFilled from '@carbon/icons-react/es/WarningAltFilled';
import ArrowDown from '@carbon/icons-react/es/ArrowDown';
import ArrowUp from '@carbon/icons-react/es/ArrowUp';
import Book from '@carbon/icons-react/es/Book';
import Chemistry from '@carbon/icons-react/es/Chemistry';
import Lightning from '@carbon/icons-react/es/Lightning';
import Checkmark from '@carbon/icons-react/es/Checkmark';
import CheckmarkOutline from '@carbon/icons-react/es/CheckmarkOutline';
import ChevronDown from '@carbon/icons-react/es/ChevronDown';
import ChevronLeft from '@carbon/icons-react/es/ChevronLeft';
import ChevronRight from '@carbon/icons-react/es/ChevronRight';
import ChevronUp from '@carbon/icons-react/es/ChevronUp';
import DotMark from '@carbon/icons-react/es/DotMark';
import Time from '@carbon/icons-react/es/Time';
import Code from '@carbon/icons-react/es/Code';
import Copy from '@carbon/icons-react/es/Copy';
import DataBase from '@carbon/icons-react/es/DataBase';
import Dashboard from '@carbon/icons-react/es/Dashboard';
import ReportData from '@carbon/icons-react/es/ReportData';
import Download from '@carbon/icons-react/es/Download';
import Edit from '@carbon/icons-react/es/Edit';
import Launch from '@carbon/icons-react/es/Launch';
import View from '@carbon/icons-react/es/View';
import ViewOff from '@carbon/icons-react/es/ViewOff';
import Document from '@carbon/icons-react/es/Document';
import Flag from '@carbon/icons-react/es/Flag';
import Folder from '@carbon/icons-react/es/Folder';
import Grid from '@carbon/icons-react/es/Grid';
import Branch from '@carbon/icons-react/es/Branch';
import Draggable from '@carbon/icons-react/es/Draggable';
import Layers from '@carbon/icons-react/es/Layers';
import List from '@carbon/icons-react/es/List';
import Task from '@carbon/icons-react/es/Task';
import Renew from '@carbon/icons-react/es/Renew';
import Logout from '@carbon/icons-react/es/Logout';
import Maximize from '@carbon/icons-react/es/Maximize';
import Minimize from '@carbon/icons-react/es/Minimize';
import Mobile from '@carbon/icons-react/es/Mobile';
import Tablet from '@carbon/icons-react/es/Tablet';
import Chat from '@carbon/icons-react/es/Chat';
import Asleep from '@carbon/icons-react/es/Asleep';
import Light from '@carbon/icons-react/es/Light';
import Laptop from '@carbon/icons-react/es/Laptop';
import OverflowMenuHorizontal from '@carbon/icons-react/es/OverflowMenuHorizontal';
import SidePanelOpen from '@carbon/icons-react/es/SidePanelOpen';
import Pause from '@carbon/icons-react/es/Pause';
import Play from '@carbon/icons-react/es/Play';
import Add from '@carbon/icons-react/es/Add';
import Save from '@carbon/icons-react/es/Save';
import Search from '@carbon/icons-react/es/Search';
import SendAlt from '@carbon/icons-react/es/SendAlt';
import Settings from '@carbon/icons-react/es/Settings';
import MagicWand from '@carbon/icons-react/es/MagicWand';
import Plug from '@carbon/icons-react/es/Plug';
import Recording from '@carbon/icons-react/es/Recording';
import Star from '@carbon/icons-react/es/Star';
import Split from '@carbon/icons-react/es/Split';
import Table from '@carbon/icons-react/es/Table';
import Tag from '@carbon/icons-react/es/Tag';
import Terminal from '@carbon/icons-react/es/Terminal';
import TrashCan from '@carbon/icons-react/es/TrashCan';
import Upload from '@carbon/icons-react/es/Upload';
import User from '@carbon/icons-react/es/User';
import UserMultiple from '@carbon/icons-react/es/UserMultiple';
import Close from '@carbon/icons-react/es/Close';
import Globe from '@carbon/icons-react/es/Globe';
import Information from '@carbon/icons-react/es/Information';

import type { CarbonIconType } from '@carbon/icons-react/es/CarbonIcon';

// Aligned with CRM: IBM Carbon icon registry. The call-site API (<Icon name size className style />) is unchanged,
// only the implementation is swapped; Carbon icons use fill=currentColor and size goes through width/height.

const iconMap: Record<string, CarbonIconType> = {
  activity: Activity,
  alertCircle: WarningAltFilled,
  arrowDown: ArrowDown,
  arrowUp: ArrowUp,
  bookOpen: Book,
  beaker: Chemistry,
  bolt: Lightning,
  check: Checkmark,
  checkCircle: CheckmarkOutline,
  chevronDown: ChevronDown,
  chevronLeft: ChevronLeft,
  chevronRight: ChevronRight,
  chevronUp: ChevronUp,
  circleDot: DotMark,
  clock: Time,
  code: Code,
  copy: Copy,
  database: DataBase,
  dashboard: Dashboard,
  table: Table,
  download: Download,
  edit: Edit,
  exclamationCircle: WarningAltFilled,
  externalLink: Launch,
  eye: View,
  eyeOff: ViewOff,
  file: Document,
  folder: Folder,
  flag: Flag,
  reportView: Document,
  reportData: ReportData,
  gitBranch: Branch,
  globe: Globe,
  grid: Grid,
  gripVertical: Draggable,
  layers: Layers,
  list: List,
  listChecks: Task,
  loader: Renew,
  renew: Renew,
  logOut: Logout,
  maximize: Maximize,
  message: Chat,
  minimize: Minimize,
  mobile: Mobile,
  monitor: Laptop,
  tablet: Tablet,
  moon: Asleep,
  moreHorizontal: OverflowMenuHorizontal,
  panelLeft: SidePanelOpen,
  pause: Pause,
  pencil: Edit,
  play: Play,
  plug: Plug,
  plus: Add,
  recording: Recording,
  save: Save,
  search: Search,
  send: SendAlt,
  settings: Settings,
  sparkles: MagicWand,
  split: Split,
  star: Star,
  sun: Light,
  tag: Tag,
  terminal: Terminal,
  trash: TrashCan,
  upload: Upload,
  user: User,
  userMultiple: UserMultiple,
  information: Information,
  warning: WarningAltFilled,
  x: Close,
  close: Close,
};

export type IconName = keyof typeof iconMap;

interface IconProps {
  size?: number;
  className?: string;
  style?: CSSProperties;
}

export default function Icon({ name, ...props }: { name: IconName } & IconProps) {
  const CarbonIcon = iconMap[name];
  if (!CarbonIcon) return null;
  return <CarbonIcon aria-hidden focusable={false} {...props} />;
}

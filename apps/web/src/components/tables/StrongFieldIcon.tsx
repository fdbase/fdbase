import {
  ArrowLeftRight,
  Barcode,
  Calculator,
  Calendar,
  CalendarRange,
  CheckSquare,
  CircleDot,
  Clock,
  Coins,
  Gauge,
  GitBranch,
  Hash,
  Layers,
  Link2,
  ListOrdered,
  Mail,
  MapPin,
  MousePointerClick,
  Paperclip,
  Phone,
  SearchCode,
  Sigma,
  Sparkles,
  Star,
  Tags,
  Type,
  User,
  UserCheck,
  Users,
} from 'lucide-react';
import type { StrongFieldType, TableFieldView } from '../../api/types';
import { resolveStrongFieldType } from '../../hooks/tables/tableContract';

export interface StrongFieldIconProps {
  field: Pick<TableFieldView, 'field_type' | 'options_json'>;
  size?: number;
}

export function StrongFieldIcon({ field, size = 13 }: StrongFieldIconProps) {
  const strong: StrongFieldType = resolveStrongFieldType(field);
  switch (strong) {
    case 'text':
      return <Type size={size} strokeWidth={1.75} />;
    case 'number':
      return <Hash size={size} strokeWidth={1.75} />;
    case 'currency':
      return <Coins size={size} strokeWidth={1.75} />;
    case 'progress':
      return <Gauge size={size} strokeWidth={1.75} />;
    case 'rating':
      return <Star size={size} strokeWidth={1.75} />;
    case 'boolean':
      return <CheckSquare size={size} strokeWidth={1.75} />;
    case 'date':
      return <Calendar size={size} strokeWidth={1.75} />;
    case 'date_range':
      return <CalendarRange size={size} strokeWidth={1.75} />;
    case 'select':
      return <CircleDot size={size} strokeWidth={1.75} />;
    case 'multi_select':
      return <Tags size={size} strokeWidth={1.75} />;
    case 'stage':
      return <Layers size={size} strokeWidth={1.75} />;
    case 'url':
      return <Link2 size={size} strokeWidth={1.75} />;
    case 'email':
      return <Mail size={size} strokeWidth={1.75} />;
    case 'phone':
      return <Phone size={size} strokeWidth={1.75} />;
    case 'barcode':
      return <Barcode size={size} strokeWidth={1.75} />;
    case 'location':
      return <MapPin size={size} strokeWidth={1.75} />;
    case 'attachment':
      return <Paperclip size={size} strokeWidth={1.75} />;
    case 'member':
      return <User size={size} strokeWidth={1.75} />;
    case 'group':
      return <Users size={size} strokeWidth={1.75} />;
    case 'relation':
      return <GitBranch size={size} strokeWidth={1.75} />;
    case 'bi_relation':
      return <ArrowLeftRight size={size} strokeWidth={1.75} />;
    case 'lookup':
      return <SearchCode size={size} strokeWidth={1.75} />;
    case 'rollup':
      return <Sigma size={size} strokeWidth={1.75} />;
    case 'formula':
      return <Calculator size={size} strokeWidth={1.75} />;
    case 'created_time':
    case 'updated_time':
      return <Clock size={size} strokeWidth={1.75} />;
    case 'created_by':
    case 'updated_by':
      return <UserCheck size={size} strokeWidth={1.75} />;
    case 'auto_number':
      return <ListOrdered size={size} strokeWidth={1.75} />;
    case 'button':
      return <MousePointerClick size={size} strokeWidth={1.75} />;
    case 'ai_field':
      return <Sparkles size={size} strokeWidth={1.75} />;
  }
}

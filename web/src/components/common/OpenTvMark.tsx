import mark from '../../../../shared/brand-mark.svg?inline';
import { BRAND } from '@shared/brand';
import type { CSSProperties } from 'react';

export interface OpenTvMarkProps {
  size?: number;
  className?: string;
  title?: string;
  decorative?: boolean;
  style?: CSSProperties;
}

export function OpenTvMark({
  size = 20,
  className,
  title = BRAND.displayName,
  decorative = true,
  style,
}: OpenTvMarkProps) {
  return (
    <img
      src={mark}
      alt={decorative ? '' : title}
      width={size}
      height={size}
      className={className}
      style={style}
      aria-hidden={decorative || undefined}
    />
  );
}

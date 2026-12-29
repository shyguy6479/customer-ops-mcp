export const ALL_PERMISSIONS = [
  'orgs:read',
  'contacts:read',
  'orders:read',
  'invoices:read',
  'tickets:read',
  'tickets:write_status',
  'audit:read',
] as const;

export type Permission = (typeof ALL_PERMISSIONS)[number];

export const READ_ONLY_PERMISSIONS: readonly Permission[] = [
  'orgs:read',
  'contacts:read',
  'orders:read',
  'invoices:read',
  'tickets:read',
  'audit:read',
];

export function isKnownPermission(value: string): value is Permission {
  return (ALL_PERMISSIONS as readonly string[]).includes(value);
}

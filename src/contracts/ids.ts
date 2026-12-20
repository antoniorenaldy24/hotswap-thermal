import { z } from 'zod';

/** Crockford Base32 26-character ULID (INV-03: ASCII-sortable, safe in JS, TiDB-legal). */
export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const UlidSchema = z.string().regex(ULID_RE, 'Expected 26-char Crockford Base32 ULID');
export type Ulid = z.infer<typeof UlidSchema>;

/** Canonical 5-segment zero-padded slot path: Hall.Row.Rack.Node.GPU (ascii byte order = physical order). */
export const SLOT_PATH_RE = /^[A-Z][A-Z0-9]{0,7}(\.[A-Z][A-Z0-9]{0,7}){4}$/;
export const SlotPathSchema = z
  .string()
  .max(160)
  .regex(SLOT_PATH_RE, 'Expected Hall.Row.Rack.Node.GPU slot path (e.g. H1.C2.R12.N03.G04)');
export type SlotPath = z.infer<typeof SlotPathSchema>;

/** Topology prefix for wave solve scopes (1..5 dot-separated uppercase segments). */
export const SCOPE_PATH_RE = /^[A-Z][A-Z0-9]{0,7}(\.[A-Z][A-Z0-9]{0,7}){0,4}$/;
export const ScopePathSchema = z
  .string()
  .max(160)
  .regex(SCOPE_PATH_RE, 'Expected topology prefix (e.g. H1.C2 or H1.C2.R12)');
export type ScopePath = z.infer<typeof ScopePathSchema>;

/** 64-character lowercase hex SHA-256 digest. */
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const Sha256HexSchema = z.string().regex(SHA256_HEX_RE, 'Expected 64-char lowercase hex SHA-256');
export type Sha256Hex = z.infer<typeof Sha256HexSchema>;

/** Base64url without padding (Ed25519 signatures, keys, nonces). */
export const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
export const Base64UrlSchema = z.string().min(1).max(256).regex(BASE64URL_RE, 'Expected base64url (no padding)');
export type Base64Url = z.infer<typeof Base64UrlSchema>;

/** Normalized PCI bus ID: 4-hex domain, colon, bus:dev.fn (lowercase). */
export const PCI_BUS_RE = /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/;
export const PciBusIdSchema = z.string().regex(PCI_BUS_RE, 'Expected normalized PCI bus ID (e.g. 0000:1b:00.0)');
export type PciBusId = z.infer<typeof PciBusIdSchema>;

/** Jira issue key (e.g. OPS-1234). */
export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,15}-\d{1,8}$/;
export const IssueKeySchema = z.string().max(32).regex(ISSUE_KEY_RE, 'Expected Jira issue key');
export type IssueKey = z.infer<typeof IssueKeySchema>;

/** Normalized GPU serial (uppercase ASCII alphanumeric + hyphen/underscore). */
export const SERIAL_RE = /^[A-Z0-9][A-Z0-9_-]{2,63}$/;
export const SerialSchema = z.string().min(3).max(64).regex(SERIAL_RE, 'Expected normalized GPU serial');
export type Serial = z.infer<typeof SerialSchema>;

/** Atlassian accountId. */
export const AccountIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9:_-]+$/);
export type AccountId = z.infer<typeof AccountIdSchema>;

/** Cage identifier (e.g. SPC-A, SPC-Z). */
export const CageIdSchema = z.string().min(1).max(64).regex(/^[A-Z0-9][A-Z0-9_-]{0,63}$/);
export type CageId = z.infer<typeof CageIdSchema>;

/**
 * Location reference grammar (`02_DATA_STATE_CONCURRENCY.md` §3.1.3):
 * slot:<slotPath> | cage:<cageId> | resv:<cageId>:<waveId> | bench:<cageId> | burnin:<cageId>
 * | transit:<fromCage>><toCage> | oem:<rmaId> | unknown:<cageId> | external:genesis | external:archive
 */
export const LOCATION_REF_RE =
  /^(?:slot:[A-Z][A-Z0-9]{0,7}(?:\.[A-Z][A-Z0-9]{0,7}){4}|(?:cage|bench|burnin|unknown):[A-Z0-9][A-Z0-9_-]{0,63}|resv:[A-Z0-9][A-Z0-9_-]{0,63}:[0-9A-HJKMNP-TV-Z]{26}|transit:[A-Z0-9][A-Z0-9_-]{0,63}>[A-Z0-9][A-Z0-9_-]{0,63}|oem:[0-9A-HJKMNP-TV-Z]{26}|external:(?:genesis|archive))$/;
export const LocationRefSchema = z.string().max(200).regex(LOCATION_REF_RE, 'Invalid custody location_ref');
export type LocationRef = z.infer<typeof LocationRefSchema>;

/** Locked `serial_unit.last_custody_ref` format: "<cage_id>:<seq>". */
export const LAST_CUSTODY_REF_RE = /^[A-Z0-9][A-Z0-9_-]{0,63}:\d+$/;
export const LastCustodyRefSchema = z.string().max(48).regex(LAST_CUSTODY_REF_RE);
export type LastCustodyRef = z.infer<typeof LastCustodyRefSchema>;

/** Epoch milliseconds UTC (non-negative safe integer). */
export const EpochMsSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export type EpochMs = z.infer<typeof EpochMsSchema>;

/** Idempotency / client request key (<= 64 ASCII chars). */
export const ClientRequestIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/);
export type ClientRequestId = z.infer<typeof ClientRequestIdSchema>;

/** Exact 1/60-cent integer unit used across the MCF solver and DualCertificateV1 (INV-08). */
export const Cost60Schema = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
export type Cost60 = z.infer<typeof Cost60Schema>;

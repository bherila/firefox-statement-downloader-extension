# Local bulk download inventory

The persistent background page saves a provider's inventory under
`fsd:<provider>:manifest` in Firefox local extension storage. The JSON
object has `schema` equal to `fsd.downloads.v1` and an `entries` array.
Each successful bulk save replaces the entry for its provider and stable
document ID. An absent inventory starts empty. Older progress flags and
filename-only imports contain no byte evidence and never become inventory
entries. Unknown inventory versions are rejected, never overwritten.

| Field | Meaning |
| --- | --- |
| provider, id | Provider key and provider document identity |
| category, rawType | Category and most specific available subtype, falling back to category |
| date | Source date if available, otherwise null |
| path | Relative download path |
| scope | Opaque provider-specific alias for the available account, plan, member or provider scope |
| byteLength, sha256 | Length and lowercase hexadecimal SHA-256 of the exact bytes offered to Firefox |
| completedAt, downloadId, startedAt | ISO completion timestamp, Firefox download ID and browser start time |

The extension never re-fetches a file to hash it. URL-backed reports are
read once into memory before saving. Firefox must report completion before
a record is written. The checksum describes the original download. Firefox
does not give the extension access to reread arbitrary files on disk.

In Settings, **Export download inventory as JSON** produces a local file
with the same schema. It substitutes stable, installation-specific aliases
for id, path and rawType, omits startedAt and limits categories and dates
to recognized formats. Compare files using byteLength and sha256. Treat
this file as private even with aliases. Neither export nor storage includes
request headers, source URLs, credentials or document contents. Receipt
source exports and uploads for review are separate operations.

# Working on the independent broker

The purpose and phased boundary are in README.md and SECURITY.md. This
package is extracted from Fauxmarchy, but its tests and development
installation must work without that checkout, guest, or plugin. Keep the
user's ordinary pass store authoritative. Do not weaken the startup guard
until authenticated approval and consumer boundaries are established and
independently tested. Use synthetic fixtures; never commit or print secrets.
Preserve existing wire compatibility only where it does not conflict with
correct authorization.

Run npm test and bash -n install.sh and bash -n phone/fx-approve before
submitting changes. Runtime service activation, live store migration, and
Fauxmarchy replacement are distinct from the extraction. Retain the license
and source provenance in NOTICE.md.

# ADR 0020: Require explicit record incarnation for recreation

Status: local implementation direction, 2026-09-14. Isolated schemas, synthetic SQL/replay and
portable durable client integration and a fixed synthetic retained-marker target are implemented;
real product marker policy/codec, physical host integration and deployment remain gated.

An old offline put and an intentional same-ID recreation are indistinguishable in v1 and the
current experimental v2 envelope. The next record protocol will separate creation from update:
the server assigns the Record Incarnation, and recreation must name the completed erased
incarnation it replaces. Updates, deletes, changes and receipts carry the exact incarnation.
Missing identity never means permission to create or to infer a replacement.

Adding only a client-generated UUID would let stale work bypass erasure. Forbidding all ID reuse
would be simpler, but conflicts with the recovery plan's explicit recreation requirement. A
conditional create command adds one branch while preserving intentional reuse and preventing
automatic rebinding of old work. Record Incarnation is distinct from product-owned retained-marker
lineage; the synthetic fixture's equality between them is not a production contract.

Keep the existing v1 and experimental v2 formats strict and unchanged. Implement the new contract
as a separately discriminated local experiment first: optional incarnation fields would let
unprotected requests pass, while changing v2 in place would break its current strict consumers. The
[record protocol design](../RECOVERY_RECORD_PROTOCOL.md) specifies admission, replay, client
behavior, failure cases and staged acceptance. ADR 0019 continues to govern independent erasure
history and restoration. This proposal does not select a production authority or migration.

The retained slice uses an explicit `retain` command and an erased head with null content plus a
separate strict marker. One fixed synthetic target checks the existing marker envelope, account
slot, product lineage and current ancestor version before witnessed intent. Ordinary erase is
not allowed at that target; generic updates cannot write deleted markers. The initial synthetic
policy changed both server incarnation and product lineage; the amendment below replaces that rule.
This decision does not assign real product lineage semantics to the platform: the active codec
and target policy in the local lab are synthetic. Older disposable record labs have no marker
columns and are rejected rather than silently upgraded; no published migration or v1/v2 contract
is changed. The unshipped record schema's strict earlier readers reject its new marker fields.

Amendment, 2026-09-14: explicit recreation now changes the server incarnation while preserving
the product lineage. Its candidate must name the observed deleted product version in its bounded
ancestry, as well as match the exact erased server incarnation/revision. Replacing product lineage
would discard the continuity needed to distinguish descendants from unrelated offline work.
Known versions in retained heads/ancestry cannot be recycled; missing ancestry is not repaired
by the server. This changes only the fixed synthetic policy, not real product codecs, mounted
routes, a production storage adapter or the caller's responsibility for a newly confirmed intent.

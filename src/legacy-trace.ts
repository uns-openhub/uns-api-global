// Frozen adapter for archived step.confirmed rows. These tables contain
// explicit output evidence and a single mapped input, not input visits.
export const legacyTrace = {
  kind: "production.step.confirmed",
  fields: [
    "coil_id",
    "step_no",
    "aggregate_id",
    "batch_id",
    "input_coil_id",
    "lineage_status",
  ],
  hit: (ids: string) => `coil_id in (${ids}) or input_coil_id in (${ids})`,
  partition: "aggregate_id,coalesce(batch_id,business_event_id)",
};
export function legacyParticipation(
  productId: string,
  batch: string | null,
  input: string | null,
  status: string | null,
) {
  const output =
    status === "confirmed" && batch && input && input !== productId;
  return {
    productType: "product",
    role: output ? ("output" as const) : ("visit" as const),
    mapped: output ? input : null,
    review: status === "review" || (status === "confirmed" && !output),
  };
}

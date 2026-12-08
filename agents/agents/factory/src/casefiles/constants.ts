// INVARIANT: an investigation's evidence.zip can be larger than one MongoDB document may be, so it
// is kept in a GridFS bucket and the casefile holds only its id.
export const EVIDENCE_BUCKET_NAME = "evidence";

export type RateLimit = {
  bucket: string;
  limit: number;
  windowMs: number;
};

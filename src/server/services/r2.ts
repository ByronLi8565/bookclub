/** Every object the options match. R2 answers at most 1000 per page, so a single
 *  `list` would silently ignore the rest. */
export async function listObjects(bucket: R2Bucket, options: R2ListOptions): Promise<R2Object[]> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ ...options, cursor });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

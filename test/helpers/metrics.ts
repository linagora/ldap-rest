import { outboundRequestDuration } from '../../src/lib/metrics';

/** A sample of the outbound histogram for `target` under `status` */
const outboundSample = async (
  suffix: 'count' | 'sum',
  target: string,
  status: string
): Promise<number> =>
  (await outboundRequestDuration.get()).values.find(v => {
    const labels: Record<string, string | number | undefined> = v.labels;
    return (
      v.metricName ===
        `ldap_rest_outbound_request_duration_seconds_${suffix}` &&
      labels.target === target &&
      labels.status === status
    );
  })?.value ?? 0;

/** How many calls to `target` the outbound histogram holds under `status` */
export const outboundCalls = (
  target: string,
  status: string
): Promise<number> => outboundSample('count', target, status);

/** The seconds the calls to `target` under `status` took, added up */
export const outboundSeconds = (
  target: string,
  status: string
): Promise<number> => outboundSample('sum', target, status);

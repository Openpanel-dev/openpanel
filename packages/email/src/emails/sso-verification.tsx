import { Text } from '@react-email/components';
import { z } from 'zod';
import { Layout } from '../components/layout';

export const zSsoVerification = z.object({
  code: z.string(),
  organizationId: z.string(),
});

export function SsoVerification({
  code,
  organizationId,
}: z.infer<typeof zSsoVerification>) {
  return (
    <Layout>
      <Text>
        Enter this code in OpenPanel to confirm your email and continue with{' '}
        {organizationId} SSO.
      </Text>
      <Text style={{ fontSize: 24, letterSpacing: 4 }}>{code}</Text>
      <Text>
        The code expires in five minutes. Only enter it in the browser where you
        started signing in. If you did not request this, ignore this email.
      </Text>
    </Layout>
  );
}

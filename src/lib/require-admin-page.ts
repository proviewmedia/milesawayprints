import { notFound } from 'next/navigation';
import { createSupabaseServerClient } from './supabase-server';
import { isAdminEmail } from './admin';

/**
 * Guard for admin pages that read data with the service role. The admin
 * layout already checks, but Next can render a page without running its
 * layout again, so each such page checks for itself too.
 */
export async function requireAdminPage(): Promise<void> {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !isAdminEmail(user.email)) notFound();
}

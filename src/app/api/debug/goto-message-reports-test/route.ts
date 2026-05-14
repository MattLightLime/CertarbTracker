import { NextResponse } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getGotoAccessToken } from "@/lib/goto/auth";
import { getGotoUserInfo } from "@/lib/goto/calls";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/debug/goto-message-reports-test
 *
 * The breakthrough endpoint, found via the GoTo portal's DevTools:
 *   POST https://api.jive.com/message-reports-bff/v1/graphql
 *   header: x-jive-organization-id: <pbx/org id>
 *
 * It's a GraphQL BFF, ORG-SCOPED (not per-line ownerPhoneNumber) — so it
 * sidesteps the per-line 403 wall entirely. The portal's `charts` query
 * returns aggregate counts; there's almost certainly a sibling query that
 * returns the actual message rows.
 *
 * This probe does two things:
 *   1. Smoke test — run the portal's `charts` query with OUR OAuth token.
 *      Confirms our credential (different OAuth client than the portal) can
 *      hit this BFF at all.
 *   2. Introspection — dump the GraphQL schema so we can see every available
 *      query + the message-row type's fields, and build the sync precisely.
 *
 * Org id: derived from getGotoUserInfo().organizationKey, falling back to the
 * known pbx id from the DevTools capture.
 */

const BFF_URL = "https://api.jive.com/message-reports-bff/v1/graphql";
const KNOWN_ORG_ID = "a45c2deb-e9c3-45ac-9991-aceab930c6c6"; // from DevTools capture

export async function GET() {
  const auth = createSupabaseServer();
  const {
    data: { user },
  } = await auth.auth.getUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const supabase = createSupabaseAdmin();
  const tokens = await getGotoAccessToken(supabase);
  const info = await getGotoUserInfo(tokens);
  const orgId = (info.organizationKey ?? "").trim() || KNOWN_ORG_ID;

  const headers = {
    Authorization: `Bearer ${tokens.access_token}`,
    "Content-Type": "application/json",
    "x-jive-organization-id": orgId,
  };

  const gql = async (label: string, body: unknown) => {
    const res = await fetch(BFF_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* keep raw */
    }
    return { label, status: res.status, body: parsed };
  };

  // ── 1. Smoke test — the exact `charts` query the portal runs.
  const now = new Date();
  const from = new Date(now.getTime() - 7 * 86_400_000);
  const chartsResult = await gql("charts (smoke test — does our token work?)", {
    operationName: "charts",
    variables: {
      request: {
        messageGroupBy: "UNGROUPED",
        filters: {
          from: from.toISOString(),
          to: now.toISOString(),
          direction: null,
          isSpam: null,
          sources: [],
          participantTouchpoints: [],
          participantNames: [],
          hasAttachment: null,
          isGroupMessage: null,
          deliveryStatusGroups: [],
        },
        granularity: "DAY",
        timeZone: "America/Denver",
      },
    },
    query:
      "query charts($request: ChartsRequest!) {\n  charts(chartsRequest: $request) {\n    dateTime\n    totalInboundMessageCount\n    totalOutboundMessageCount\n    totalMessagesCount\n    __typename\n  }\n}",
  });

  // ── 2. Introspection — full query list + every type's fields. This reveals
  //      the query that returns message ROWS and exactly what fields it has.
  const introspectionResult = await gql("introspection (full schema)", {
    operationName: "Introspect",
    query: `query Introspect {
      __schema {
        queryType { name }
        types {
          name
          kind
          fields {
            name
            args { name type { name kind ofType { name kind } } }
            type { name kind ofType { name kind ofType { name kind ofType { name } } } }
          }
          inputFields { name type { name kind ofType { name kind } } }
        }
      }
    }`,
  });

  return NextResponse.json({
    bff_url: BFF_URL,
    org_id_used: orgId,
    org_id_source: info.organizationKey ? "getGotoUserInfo" : "hardcoded fallback",
    token_works:
      chartsResult.status >= 200 && chartsResult.status < 300
        ? "YES — our token can hit the message-reports BFF"
        : `NO — charts query returned ${chartsResult.status}`,
    charts: chartsResult,
    introspection: introspectionResult,
  });
}

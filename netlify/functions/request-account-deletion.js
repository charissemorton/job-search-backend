// PROD-56: self-serve account deletion request.
// POST with "Authorization: Bearer <Supabase access token>".
// Flags the account (subscriptions.deletion_requested_at), cancels any active Stripe
// subscription immediately with no proration or refund, and reports whether the
// account was used. Nothing is deleted here: Penelope runs the deletion SQL within 72 hours.

const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
);

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

// Stripe statuses that no longer bill, so there is nothing to cancel
const ENDED_STATUSES = ['canceled', 'incomplete_expired'];

function respond(statusCode, body) {
    return {
        statusCode,
        headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        body: JSON.stringify(body)
    };
}

async function countRows(table, userId) {
    const { count, error } = await supabase
        .from(table)
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId);
    if (error) throw new Error(`${table} count failed: ${error.message}`);
    return count || 0;
}

// Used = ran an analysis, generated a document, has any usage counted, or ever had a Stripe customer
async function wasAccountUsed(userId, sub) {
    if (sub.stripe_customer_id) return true;
    if ((sub.analyses_used || 0) > 0 || (sub.resumes_used || 0) > 0 || (sub.covers_used || 0) > 0) return true;
    const [analyses, documents] = await Promise.all([
        countRows('analyses_log', userId),
        countRows('user_documents', userId)
    ]);
    return analyses > 0 || documents > 0;
}

exports.handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 200, headers: CORS, body: '' };
    }
    if (event.httpMethod !== 'POST') {
        return respond(405, { error: 'Method not allowed' });
    }

    // 1. Who is asking: the user ID comes only from the verified session token
    const authHeader = event.headers?.authorization || event.headers?.Authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
        return respond(401, { error: 'Not signed in' });
    }
    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    const userId = authData?.user?.id;
    if (authError || !userId) {
        return respond(401, { error: 'Not signed in' });
    }

    try {
        // 2. The user's subscription row
        const { data: sub, error: subError } = await supabase
            .from('subscriptions')
            .select('user_id, tier, status, stripe_customer_id, stripe_subscription_id, analyses_used, resumes_used, covers_used, deletion_requested_at')
            .eq('user_id', userId)
            .maybeSingle();
        if (subError) throw new Error(`subscription read failed: ${subError.message}`);
        if (!sub) {
            return respond(409, { error: 'no_subscription_row' });
        }

        // 3. Used vs unused, decided before anything changes (the cancellation webhook resets usage counters)
        const used = await wasAccountUsed(userId, sub);

        // 4. Repeat request: same answer, no second Stripe call
        if (sub.deletion_requested_at) {
            return respond(200, { used, stripeCanceled: false, alreadyRequested: true });
        }

        // 5. Set the lockout flag. Only succeeds if it is still empty, so two simultaneous calls can't both proceed
        const requestedAt = new Date().toISOString();
        const { data: flagged, error: flagError } = await supabase
            .from('subscriptions')
            .update({ deletion_requested_at: requestedAt })
            .eq('user_id', userId)
            .is('deletion_requested_at', null)
            .select('user_id');
        if (flagError) throw new Error(`flag update failed: ${flagError.message}`);
        if (!flagged || flagged.length === 0) {
            return respond(200, { used, stripeCanceled: false, alreadyRequested: true });
        }

        // 6. Cancel any live Stripe subscription now, no proration, no refund.
        //    If Stripe fails, clear the flag so the user is never locked out while still being billed.
        let stripeCanceled = false;
        if (sub.stripe_subscription_id) {
            try {
                const stripeSub = await stripe.subscriptions.retrieve(sub.stripe_subscription_id);
                if (!ENDED_STATUSES.includes(stripeSub.status)) {
                    await stripe.subscriptions.cancel(sub.stripe_subscription_id, {
                        prorate: false,
                        invoice_now: false
                    });
                    stripeCanceled = true;
                }
            } catch (stripeErr) {
                console.error('request-account-deletion: Stripe cancel failed:', stripeErr.message);
                const { error: undoError } = await supabase
                    .from('subscriptions')
                    .update({ deletion_requested_at: null })
                    .eq('user_id', userId)
                    .eq('deletion_requested_at', requestedAt);
                if (undoError) {
                    console.error('request-account-deletion: could not clear flag after Stripe failure:', undoError.message);
                }
                return respond(502, { error: 'stripe_cancel_failed' });
            }
        }

        console.log(`request-account-deletion: flagged user ${userId}, used=${used}, stripeCanceled=${stripeCanceled}`);
        return respond(200, { used, stripeCanceled });

    } catch (err) {
        console.error('request-account-deletion:', err.message);
        return respond(500, { error: 'request_failed' });
    }
};

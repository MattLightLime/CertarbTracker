-- =============================================================================
-- Seed the 10 lead sources. Idempotent — safe to re-run.
-- =============================================================================

insert into public.lead_sources (slug, display_name, source_type, tracking_method, market, notes)
values
    ('homepros_magazine',     'HomePros Magazine',      'print',           'callrail',        null,        'Music City branding in some Jobber records'),
    ('homeconcepts_magazine', 'HomeConcepts Magazine',  'print',           'callrail',        null,        null),
    ('website_main',          'Website (Main)',         'digital_organic', 'form+callrail',   null,        '629-CUT-TREE tracking number'),
    ('website_nashville',     'Website (Nashville)',    'digital_organic', 'form+callrail',   'nashville', null),
    ('yard_signs',            'Yard Signs',             'offline',         'goto',            null,        'Hurricane yard signs label in GoTo'),
    ('referral',              'Referrals',              'referral',        'manual',          null,        'Triggered when no other source matches'),
    ('google_ads',            'Google Ads',             'digital_paid',    'api',             null,        null),
    ('facebook_ads',          'Facebook Ads',           'digital_paid',    'api',             null,        null),
    ('google_lsa',            'Google LSA',             'digital_paid',    'api',             null,        'Local Services Ads'),
    ('google_my_business',    'Google My Business',     'digital_organic', 'goto+api',        null,        'GMB calls labeled in GoTo')
on conflict (slug) do update set
    display_name    = excluded.display_name,
    source_type     = excluded.source_type,
    tracking_method = excluded.tracking_method,
    notes           = excluded.notes,
    updated_at      = now();

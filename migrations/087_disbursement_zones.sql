-- Disbursement zones (Dec 2026): the Super Admin creates and names the zones used for Disbursement Officer
-- anti-collusion routing, decides which states belong to each, and may place an officer in a zone directly.
-- A request never goes to a Disbursement Officer in the zone it came from. Every change is audited.
-- Seeded with the North / South split routing used until now, so nothing changes until the Super Admin edits it.

CREATE TABLE disbursement_zones (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 60),
  active      boolean NOT NULL DEFAULT true,
  created_by  uuid REFERENCES staff(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES staff(id),
  updated_at  timestamptz
);
CREATE UNIQUE INDEX disbursement_zones_name_uq ON disbursement_zones (lower(trim(name))) WHERE active;

-- A state belongs to at most one zone.
CREATE TABLE disbursement_zone_states (
  state    text PRIMARY KEY,
  zone_id  uuid NOT NULL REFERENCES disbursement_zones(id)
);

-- Optional: place an officer in a zone directly instead of by the state on their staff profile.
CREATE TABLE disbursement_officer_zones (
  staff_id  uuid PRIMARY KEY REFERENCES staff(id),
  zone_id   uuid NOT NULL REFERENCES disbursement_zones(id),
  reason    text NOT NULL CHECK (length(trim(reason)) >= 5),
  set_by    uuid REFERENCES staff(id),
  set_at    timestamptz NOT NULL DEFAULT now()
);

WITH n AS (INSERT INTO disbursement_zones (name) VALUES ('North') RETURNING id),
     s AS (INSERT INTO disbursement_zones (name) VALUES ('South') RETURNING id)
INSERT INTO disbursement_zone_states (state, zone_id)
SELECT st, (SELECT id FROM n) FROM unnest(ARRAY['ADAMAWA','BAUCHI','BORNO','GOMBE','TARABA','YOBE','JIGAWA','KADUNA','KANO','KATSINA','KEBBI','SOKOTO','ZAMFARA','BENUE','KOGI','KWARA','NASARAWA','NIGER','PLATEAU','FCT (ABUJA)']) st
UNION ALL
SELECT st, (SELECT id FROM s) FROM unnest(ARRAY['ABIA','ANAMBRA','EBONYI','ENUGU','IMO','AKWA IBOM','BAYELSA','CROSS RIVER','DELTA','EDO','RIVERS','EKITI','LAGOS','OGUN','ONDO','OSUN','OYO']) st;

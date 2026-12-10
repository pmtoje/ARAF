-- ARAF Intelligence: the request's documents against the credit calculator (rules only, advisory). Each review run
-- keeps the findings it showed: [{key, area, title, calculator, documents, level OK|WATCH|FLAG|NA, note, source}].
ALTER TABLE intelligence_reviews ADD COLUMN findings jsonb NOT NULL DEFAULT '[]'::jsonb;

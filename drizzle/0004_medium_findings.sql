CREATE TABLE "audit_log" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"subject_user_id" text,
	"action" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "waiver_template_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"template_id" text NOT NULL,
	"version" integer NOT NULL,
	"body_hash" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tech_inspections" ADD COLUMN "shop_link_with_driver" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tech_inspections" ADD COLUMN "revoked_stickers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "waiver_template_versions" ADD CONSTRAINT "waiver_template_versions_template_id_waiver_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."waiver_templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_subject" ON "audit_log" USING btree ("subject_user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "waiver_wording_once" ON "waiver_template_versions" USING btree ("template_id","body_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "tech_event_sticker" ON "tech_inspections" USING btree ("event_id","sticker_number");--> statement-breakpoint
-- Start the wording history with what each document says today, so the text behind
-- every signature made from now on (and every existing one still on that wording) is kept.
INSERT INTO "waiver_template_versions" ("id", "template_id", "version", "body_hash", "title", "body")
SELECT gen_random_uuid()::text, "id", "version", encode(sha256(convert_to("body", 'UTF8')), 'hex'), "title", "body"
FROM "waiver_templates"
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- Uploaded tech forms used to be stored as a public storage address. They are now reached only
-- through the app (/api/files/…), which checks who is asking; the path within the store is unchanged.
UPDATE "tech_inspections"
SET "paper_file" = '/api/files' || regexp_replace("paper_file", '^https?://[^/]+', '')
WHERE "paper_file" ~ '^https?://';

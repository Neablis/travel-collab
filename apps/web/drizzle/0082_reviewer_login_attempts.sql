CREATE TABLE "reviewer_login_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"outcome" text NOT NULL,
	"reason" text NOT NULL,
	"ip" text
);
--> statement-breakpoint
CREATE INDEX "reviewer_login_attempts_outcome_at" ON "reviewer_login_attempts" USING btree ("outcome","at");
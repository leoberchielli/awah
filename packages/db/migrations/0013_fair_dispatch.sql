CREATE TABLE "fair_turns" (
	"queue" text NOT NULL,
	"org_id" uuid NOT NULL,
	"served_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fair_turns_queue_org_id_pk" PRIMARY KEY("queue","org_id")
);
--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "fair_turns" ADD CONSTRAINT "fair_turns_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;
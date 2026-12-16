// Test supervisor only. No privileged connection is passed to the adapter.
import {SQL} from 'bun';
import {randomBytes} from 'node:crypto';

const nonce=()=>randomBytes(32).toString('hex');
export async function createJournalSchema(admin:SQL){
    await admin`CREATE SCHEMA resume`;
    await admin`CREATE TABLE resume.events (
      project text NOT NULL,seq integer NOT NULL CHECK(seq>0),
      operation text NOT NULL CHECK(operation ~ '^[a-f0-9]{64}$'),
      body text NOT NULL CHECK(octet_length(body)<=65536),
      mac text NOT NULL CHECK(mac ~ '^[a-f0-9]{64}$'),
      PRIMARY KEY(project,seq), UNIQUE(project,operation))`;
    await admin`ALTER TABLE resume.events ENABLE ROW LEVEL SECURITY`;
    await admin`ALTER TABLE resume.events FORCE ROW LEVEL SECURITY`;
}

const primary={writer:'resume_first',reader:'resume_reader',setup:'resume_second',policy:'resume_settings'} as const;
const secondary={writer:'next_first',reader:'next_reader',setup:'next_second',policy:'next_settings'} as const;
type Roles=typeof primary|typeof secondary;
export async function provision(admin:SQL,connection:string,project:string,
  user:Roles[keyof Roles]='resume_first'){
  if(![...Object.values(primary),...Object.values(secondary)].includes(user)){throw new Error('unexpected fixture role');}
  const password=nonce();
  const readOnly=user===primary.reader||user===primary.policy||user===secondary.reader||user===secondary.policy;
  // DDL cannot bind a value parameter. Only UTF-8 encoded hex enters the
  // policy expression. PostgreSQL compares the decoded canonical tuple.
  const value="convert_from(decode('"+Buffer.from(project,'utf8').toString('hex')+"','hex'),'UTF8')";
  // Only constants above and freshly generated hex enter this fixture DDL.
  await admin.unsafe(`CREATE ROLE ${user} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS
    PASSWORD '${password}'`);
  await admin.unsafe(`GRANT USAGE ON SCHEMA resume TO ${user}`);
  await admin.unsafe(`GRANT ${readOnly?'SELECT':'SELECT,INSERT'} ON resume.events TO ${user}`);
  await admin.unsafe(`CREATE POLICY ${user} ON resume.events FOR ALL TO ${user}
    USING(project=${value}) WITH CHECK(project=${value})`);
  const url=new URL(connection);
  url.username=user;
  url.password=password;
  return {url:url.href,key:nonce()};
}

async function createAutoSchema(admin:SQL){
  await createJournalSchema(admin);
  await admin`CREATE TABLE resume.auto (
    project text NOT NULL,device uuid NOT NULL,kind text NOT NULL,operation text NOT NULL,
    body text NOT NULL,mac text NOT NULL,PRIMARY KEY(project,device,kind,operation))`;
  await admin`CREATE UNIQUE INDEX auto_version ON resume.auto(project,device,((body::jsonb)->>'sourceId'))
    WHERE kind='admission'`;
  // Pause setup or one admission before commit. The service and native
  // side are unmodified. No authority or pending evidence is seeded.
  await admin`CREATE FUNCTION resume.pause_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(455018,
      CASE NEW.kind WHEN 'enrollment' THEN 2 WHEN 'activation' THEN 3 ELSE 1 END);
      RETURN NEW; END $$`;
  await admin`CREATE TRIGGER pause_ordering BEFORE INSERT ON resume.auto
    FOR EACH ROW WHEN (NEW.kind IN ('enrollment','activation') OR
      (NEW.kind='admission' AND (NEW.body::jsonb)->>'sourceId'='ordering'))
    EXECUTE FUNCTION resume.pause_insert()`;
  await admin`ALTER TABLE resume.auto ENABLE ROW LEVEL SECURITY`;
  await admin`ALTER TABLE resume.auto FORCE ROW LEVEL SECURITY`;
}

export async function provisionAuto(url:string,project:string,settings=false,additional=false){
  const admin=new SQL(url,{max:1});
  try{
    if(!additional){await createAutoSchema(admin);}
    // Both projects share the same schema and use disjoint roles, policies and keys.
    const names=additional?secondary:primary;
    const suffix=additional?'_next':'';
    const writer=await provision(admin,url,project,names.writer),reader=await provision(admin,url,project,names.reader);
    const setup=await provision(admin,url,project,names.setup);
    await admin.unsafe(`REVOKE ALL ON resume.events FROM ${names.setup}`);
    await admin.unsafe(`GRANT SELECT ON resume.auto TO ${names.writer},${names.reader},${names.setup}`);
    await admin.unsafe(`GRANT INSERT ON resume.auto TO ${names.setup},${names.writer}`);
    const scope="project=convert_from(decode('"+Buffer.from(project).toString('hex')+"','hex'),'UTF8')";
    await admin.unsafe(`CREATE POLICY enrollment${suffix} ON resume.auto FOR ALL TO ${names.setup}
      USING(${scope} AND kind IN ('enrollment','activation')) WITH CHECK(${scope} AND kind IN ('enrollment','activation'))`);
    await admin.unsafe(`CREATE POLICY capture${suffix} ON resume.auto FOR ALL TO ${names.writer}
      USING(${scope}) WITH CHECK(${scope} AND kind IN ('admission','attempt','confirmation','hold'))`);
    await admin.unsafe(`CREATE POLICY reader${suffix} ON resume.auto FOR SELECT TO ${names.reader}
      USING(${scope} AND kind IN ('enrollment','activation'))`);
    let policyUrl='';
    if(settings){
      policyUrl=(await provision(admin,url,project,names.policy)).url;
      await admin.unsafe(`REVOKE ALL ON resume.events FROM ${names.policy}`);
      await admin.unsafe(`GRANT SELECT,INSERT ON resume.auto TO ${names.policy}`);
      await admin.unsafe(`CREATE POLICY settings${suffix} ON resume.auto FOR ALL TO ${names.policy}
        USING(${scope} AND kind IN ('enrollment','activation','policy','policy-start'))
        WITH CHECK(${scope} AND kind IN ('policy','policy-start'))`);
      await admin.unsafe(`CREATE POLICY active${suffix} ON resume.auto FOR SELECT TO ${names.reader}
        USING(${scope} AND kind IN ('policy','policy-start'))`);
    }
    return {writer:writer.url,reader:reader.url,setup:setup.url,policyUrl,key:Buffer.from(writer.key,'hex')};
  }finally{await admin.close();}
}

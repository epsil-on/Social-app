-- Social app schema: profiles, follows, posts, reels, stories, notes, DMs,
-- locked chats, ghost mode, notifications, period tracker, storage.
-- Every table has Row Level Security; privileged logic lives in functions.

create extension if not exists pgcrypto with schema extensions;

-- =========================================================
-- PROFILES
-- =========================================================
create table public.profiles (
  id uuid primary key references auth.users on delete cascade,
  username text unique not null check (username ~ '^[a-z0-9._]{3,30}$'),
  full_name text not null default '' check (char_length(full_name) <= 60),
  bio text not null default '' check (char_length(bio) <= 300),
  avatar_path text,
  is_private boolean not null default false,
  ghost_mode boolean not null default false,
  dm_font text not null default 'system' check (dm_font in ('system','serif','mono','rounded')),
  dm_theme text not null default 'default' check (dm_theme in ('default','midnight','forest','sand','rose')),
  notif_likes boolean not null default true,
  notif_comments boolean not null default true,
  notif_follows boolean not null default true,
  notif_messages boolean not null default true,
  created_at timestamptz not null default now()
);
alter table public.profiles enable row level security;
create policy "profiles readable by signed-in users" on public.profiles
  for select to authenticated using (true);
create policy "users update own profile" on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- Private per-user data (only the owner can read it)
create table public.user_private (
  user_id uuid primary key references auth.users on delete cascade,
  lock_pin_hash text,
  cycle_length int not null default 28 check (cycle_length between 20 and 45),
  period_length int not null default 5 check (period_length between 1 and 10)
);
alter table public.user_private enable row level security;
create policy "own private row read" on public.user_private
  for select to authenticated using (user_id = auth.uid());
create policy "own private row update" on public.user_private
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
-- lock_pin_hash must never be readable or writable by clients, even the owner
revoke all on public.user_private from authenticated, anon;
grant select (user_id, cycle_length, period_length) on public.user_private to authenticated;
grant update (cycle_length, period_length) on public.user_private to authenticated;

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, username, full_name)
  values (new.id,
          lower(coalesce(new.raw_user_meta_data->>'username', 'user' || substr(new.id::text,1,8))),
          coalesce(new.raw_user_meta_data->>'full_name', ''));
  insert into public.user_private (user_id) values (new.id);
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.username_available(p_username text)
returns boolean language sql stable security definer set search_path = public as $$
  select lower(p_username) ~ '^[a-z0-9._]{3,30}$'
     and not exists (select 1 from profiles where username = lower(p_username));
$$;
grant execute on function public.username_available(text) to anon, authenticated;

-- =========================================================
-- FOLLOWS (private accounts get requests)
-- =========================================================
create table public.follows (
  follower_id uuid not null references public.profiles on delete cascade,
  following_id uuid not null references public.profiles on delete cascade,
  status text not null default 'accepted' check (status in ('accepted','pending')),
  created_at timestamptz not null default now(),
  primary key (follower_id, following_id),
  check (follower_id <> following_id)
);
create index follows_following_idx on public.follows (following_id, status);
alter table public.follows enable row level security;
create policy "follows readable" on public.follows for select to authenticated using (true);
create policy "follow as self" on public.follows for insert to authenticated
  with check (follower_id = auth.uid());
create policy "accept requests to me" on public.follows for update to authenticated
  using (following_id = auth.uid()) with check (following_id = auth.uid() and status = 'accepted');
create policy "unfollow or remove follower" on public.follows for delete to authenticated
  using (follower_id = auth.uid() or following_id = auth.uid());

create or replace function public.follows_set_status()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.status := case when (select is_private from profiles where id = new.following_id)
                     then 'pending' else 'accepted' end;
  new.created_at := now();
  return new;
end $$;
create trigger follows_before_insert before insert on public.follows
  for each row execute function public.follows_set_status();

-- Switching to public auto-accepts pending requests
create or replace function public.profiles_after_privacy_change()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.is_private and not new.is_private then
    update follows set status = 'accepted' where following_id = new.id and status = 'pending';
  end if;
  return new;
end $$;
create trigger profiles_privacy_change after update of is_private on public.profiles
  for each row execute function public.profiles_after_privacy_change();

create or replace function public.can_view(p_author uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select p_author = auth.uid()
      or not coalesce((select is_private from profiles where id = p_author), true)
      or exists (select 1 from follows where follower_id = auth.uid()
                 and following_id = p_author and status = 'accepted');
$$;

-- =========================================================
-- POSTS / REELS, LIKES, COMMENTS
-- =========================================================
create table public.posts (
  id uuid primary key default gen_random_uuid(),
  author_id uuid not null default auth.uid() references public.profiles on delete cascade,
  kind text not null default 'post' check (kind in ('post','reel')),
  caption text not null default '' check (char_length(caption) <= 2200),
  media jsonb not null check (jsonb_typeof(media) = 'array' and jsonb_array_length(media) between 1 and 10),
  created_at timestamptz not null default now()
);
create index posts_author_idx on public.posts (author_id, created_at desc);
create index posts_created_idx on public.posts (created_at desc);
alter table public.posts enable row level security;
create policy "posts visible" on public.posts for select to authenticated using (public.can_view(author_id));
create policy "post as self" on public.posts for insert to authenticated with check (author_id = auth.uid());
create policy "edit own post" on public.posts for update to authenticated
  using (author_id = auth.uid()) with check (author_id = auth.uid());
create policy "delete own post" on public.posts for delete to authenticated using (author_id = auth.uid());

create table public.likes (
  post_id uuid not null references public.posts on delete cascade,
  user_id uuid not null default auth.uid() references public.profiles on delete cascade,
  created_at timestamptz not null default now(),
  primary key (post_id, user_id)
);
alter table public.likes enable row level security;
create policy "likes visible with post" on public.likes for select to authenticated
  using (exists (select 1 from posts p where p.id = post_id));
create policy "like as self" on public.likes for insert to authenticated
  with check (user_id = auth.uid() and exists (select 1 from posts p where p.id = post_id));
create policy "unlike own" on public.likes for delete to authenticated using (user_id = auth.uid());

create table public.comments (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.posts on delete cascade,
  author_id uuid not null default auth.uid() references public.profiles on delete cascade,
  body text not null check (char_length(body) between 1 and 1000),
  created_at timestamptz not null default now()
);
create index comments_post_idx on public.comments (post_id, created_at);
alter table public.comments enable row level security;
create policy "comments visible with post" on public.comments for select to authenticated
  using (exists (select 1 from posts p where p.id = post_id));
create policy "comment as self" on public.comments for insert to authenticated
  with check (author_id = auth.uid() and exists (select 1 from posts p where p.id = post_id));
create policy "delete own comment or on own post" on public.comments for delete to authenticated
  using (author_id = auth.uid() or exists (select 1 from posts p where p.id = post_id and p.author_id = auth.uid()));

-- Feed / profile / reels / single-post query with counts
create or replace function public.feed_posts(
  p_scope text, p_before timestamptz default null, p_limit int default 12,
  p_user uuid default null, p_post uuid default null)
returns table(id uuid, author_id uuid, kind text, caption text, media jsonb, created_at timestamptz,
              username text, full_name text, avatar_path text,
              like_count int, comment_count int, liked boolean)
language sql stable security invoker set search_path = public as $$
  select p.id, p.author_id, p.kind, p.caption, p.media, p.created_at,
         pr.username, pr.full_name, pr.avatar_path,
         (select count(*)::int from likes l where l.post_id = p.id),
         (select count(*)::int from comments c where c.post_id = p.id),
         exists (select 1 from likes l where l.post_id = p.id and l.user_id = auth.uid())
  from posts p join profiles pr on pr.id = p.author_id
  where (p_before is null or p.created_at < p_before)
    and case p_scope
      when 'following' then p.author_id = auth.uid() or exists (
             select 1 from follows f where f.follower_id = auth.uid()
               and f.following_id = p.author_id and f.status = 'accepted')
      when 'explore' then p.author_id <> auth.uid()
      when 'reels'   then p.kind = 'reel'
      when 'user'    then p.author_id = p_user
      when 'user_reels' then p.author_id = p_user and p.kind = 'reel'
      when 'single'  then p.id = p_post
      else false end
  order by p.created_at desc
  limit least(greatest(p_limit, 1), 50);
$$;

create or replace function public.profile_stats(p_user uuid)
returns table(posts int, followers int, following int, follows_me text, i_follow text)
language sql stable security definer set search_path = public as $$
  select (select count(*)::int from posts where author_id = p_user),
         (select count(*)::int from follows where following_id = p_user and status = 'accepted'),
         (select count(*)::int from follows where follower_id = p_user and status = 'accepted'),
         (select status from follows where follower_id = p_user and following_id = auth.uid()),
         (select status from follows where follower_id = auth.uid() and following_id = p_user);
$$;

-- =========================================================
-- STORIES + VIEWS (ghost mode enforced on the server)
-- =========================================================
create table public.stories (
  id uuid primary key default gen_random_uuid(),
  author_id uuid not null default auth.uid() references public.profiles on delete cascade,
  media_path text not null,
  media_type text not null check (media_type in ('image','video')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours'
);
create index stories_author_idx on public.stories (author_id, expires_at);
alter table public.stories enable row level security;
create policy "active stories visible" on public.stories for select to authenticated
  using (public.can_view(author_id) and (expires_at > now() or author_id = auth.uid()));
create policy "story as self" on public.stories for insert to authenticated with check (author_id = auth.uid());
create policy "delete own story" on public.stories for delete to authenticated using (author_id = auth.uid());

create table public.story_views (
  story_id uuid not null references public.stories on delete cascade,
  viewer_id uuid not null default auth.uid() references public.profiles on delete cascade,
  viewed_at timestamptz not null default now(),
  primary key (story_id, viewer_id)
);
alter table public.story_views enable row level security;
create policy "author sees viewers, viewer sees own" on public.story_views for select to authenticated
  using (viewer_id = auth.uid() or exists (select 1 from stories s where s.id = story_id and s.author_id = auth.uid()));
create policy "record view unless ghost" on public.story_views for insert to authenticated
  with check (viewer_id = auth.uid()
    and not coalesce((select ghost_mode from profiles where id = auth.uid()), false)
    and exists (select 1 from stories s where s.id = story_id and s.author_id <> auth.uid()));

create or replace function public.story_tray()
returns table(author_id uuid, username text, avatar_path text, latest timestamptz, has_unseen boolean)
language sql stable security invoker set search_path = public as $$
  select s.author_id, pr.username, pr.avatar_path, max(s.created_at),
         bool_or(not exists (select 1 from story_views v where v.story_id = s.id and v.viewer_id = auth.uid()))
  from stories s join profiles pr on pr.id = s.author_id
  where s.expires_at > now()
    and (s.author_id = auth.uid() or exists (select 1 from follows f where f.follower_id = auth.uid()
         and f.following_id = s.author_id and f.status = 'accepted'))
  group by s.author_id, pr.username, pr.avatar_path
  order by (s.author_id = auth.uid()) desc, 5 desc, 4 desc;
$$;

-- =========================================================
-- NOTES (text + picture + audio/song, 24h, one active per user)
-- =========================================================
create table public.notes (
  id uuid primary key default gen_random_uuid(),
  author_id uuid not null default auth.uid() references public.profiles on delete cascade,
  body text not null default '' check (char_length(body) <= 60),
  image_path text,
  audio_path text,
  audio_title text check (char_length(audio_title) <= 80),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours',
  check (body <> '' or image_path is not null or audio_path is not null)
);
alter table public.notes enable row level security;
create policy "notes visible" on public.notes for select to authenticated
  using (public.can_view(author_id) and expires_at > now());
create policy "note as self" on public.notes for insert to authenticated with check (author_id = auth.uid());
create policy "delete own note" on public.notes for delete to authenticated using (author_id = auth.uid());

create or replace function public.notes_single_active()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from notes where author_id = new.author_id;
  return new;
end $$;
create trigger notes_before_insert before insert on public.notes
  for each row execute function public.notes_single_active();

-- =========================================================
-- DIRECT MESSAGES: conversations, groups, requests, locked chats
-- =========================================================
create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  is_group boolean not null default false,
  title text check (char_length(title) <= 60),
  created_by uuid references public.profiles on delete set null,
  created_at timestamptz not null default now(),
  last_message_at timestamptz
);
alter table public.conversations enable row level security;

create table public.conversation_members (
  conversation_id uuid not null references public.conversations on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  status text not null default 'accepted' check (status in ('accepted','request')),
  is_locked boolean not null default false,
  seen_at timestamptz,
  joined_at timestamptz not null default now(),
  primary key (conversation_id, user_id)
);
create index conv_members_user_idx on public.conversation_members (user_id);
alter table public.conversation_members enable row level security;

-- Private read state (used for unread counts; never visible to others)
create table public.conversation_reads (
  conversation_id uuid not null references public.conversations on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  last_read_at timestamptz not null default now(),
  primary key (conversation_id, user_id)
);
alter table public.conversation_reads enable row level security;
create policy "own reads" on public.conversation_reads for select to authenticated using (user_id = auth.uid());

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations on delete cascade,
  sender_id uuid not null default auth.uid() references public.profiles on delete cascade,
  body text not null default '' check (char_length(body) <= 4000),
  media_path text,
  media_type text check (media_type in ('image','video','audio')),
  shared_post_id uuid references public.posts on delete set null,
  created_at timestamptz not null default now(),
  check (body <> '' or media_path is not null or shared_post_id is not null)
);
create index messages_conv_idx on public.messages (conversation_id, created_at desc);
alter table public.messages enable row level security;

create or replace function public.is_member(p_conv uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from conversation_members where conversation_id = p_conv and user_id = auth.uid());
$$;

create policy "members see conversation" on public.conversations for select to authenticated using (public.is_member(id));
create policy "members rename group" on public.conversations for update to authenticated
  using (public.is_member(id) and is_group) with check (public.is_member(id) and is_group);
create policy "members see members" on public.conversation_members for select to authenticated using (public.is_member(conversation_id));
create policy "update own membership" on public.conversation_members for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid() and status = 'accepted');
create policy "leave conversation" on public.conversation_members for delete to authenticated using (user_id = auth.uid());
create policy "members read messages" on public.messages for select to authenticated using (public.is_member(conversation_id));
create policy "members send messages" on public.messages for insert to authenticated
  with check (sender_id = auth.uid() and public.is_member(conversation_id));
create policy "delete own message" on public.messages for delete to authenticated using (sender_id = auth.uid());

create or replace function public.messages_after_insert()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update conversations set last_message_at = new.created_at where id = new.conversation_id;
  insert into conversation_reads (conversation_id, user_id, last_read_at)
  values (new.conversation_id, new.sender_id, new.created_at)
  on conflict (conversation_id, user_id) do update set last_read_at = excluded.last_read_at;
  return new;
end $$;
create trigger messages_after_insert after insert on public.messages
  for each row execute function public.messages_after_insert();

-- Start (or reuse) a 1:1 chat. Goes to the other person's Requests
-- unless they follow you.
create or replace function public.start_direct(p_other uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_conv uuid; v_follows boolean;
begin
  if auth.uid() is null or p_other = auth.uid() then raise exception 'invalid recipient'; end if;
  if not exists (select 1 from profiles where id = p_other) then raise exception 'user not found'; end if;
  select c.id into v_conv from conversations c
    join conversation_members a on a.conversation_id = c.id and a.user_id = auth.uid()
    join conversation_members b on b.conversation_id = c.id and b.user_id = p_other
   where not c.is_group limit 1;
  if v_conv is not null then return v_conv; end if;
  v_follows := exists (select 1 from follows where follower_id = p_other and following_id = auth.uid() and status = 'accepted');
  insert into conversations (is_group, created_by) values (false, auth.uid()) returning id into v_conv;
  insert into conversation_members (conversation_id, user_id, status) values
    (v_conv, auth.uid(), 'accepted'),
    (v_conv, p_other, case when v_follows then 'accepted' else 'request' end);
  return v_conv;
end $$;

create or replace function public.create_group(p_title text, p_members uuid[])
returns uuid language plpgsql security definer set search_path = public as $$
declare v_conv uuid; m uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if coalesce(array_length(p_members,1),0) < 2 then raise exception 'a group needs at least 2 other members'; end if;
  insert into conversations (is_group, title, created_by)
  values (true, nullif(trim(p_title),''), auth.uid()) returning id into v_conv;
  insert into conversation_members (conversation_id, user_id, status) values (v_conv, auth.uid(), 'accepted');
  foreach m in array p_members loop
    if m <> auth.uid() and exists (select 1 from profiles where id = m) then
      insert into conversation_members (conversation_id, user_id, status)
      values (v_conv, m, case when exists (select 1 from follows where follower_id = m
              and following_id = auth.uid() and status = 'accepted') then 'accepted' else 'request' end)
      on conflict do nothing;
    end if;
  end loop;
  return v_conv;
end $$;

create or replace function public.add_group_members(p_conv uuid, p_members uuid[])
returns void language plpgsql security definer set search_path = public as $$
declare m uuid;
begin
  if not exists (select 1 from conversations where id = p_conv and is_group) or not public.is_member(p_conv) then
    raise exception 'not allowed';
  end if;
  foreach m in array p_members loop
    if exists (select 1 from profiles where id = m) then
      insert into conversation_members (conversation_id, user_id, status)
      values (p_conv, m, case when exists (select 1 from follows where follower_id = m
              and following_id = auth.uid() and status = 'accepted') then 'accepted' else 'request' end)
      on conflict do nothing;
    end if;
  end loop;
end $$;

-- Mark read: private unread state always; public "Seen" only outside ghost mode
create or replace function public.mark_read(p_conv uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_member(p_conv) then raise exception 'not a member'; end if;
  insert into conversation_reads (conversation_id, user_id, last_read_at) values (p_conv, auth.uid(), now())
  on conflict (conversation_id, user_id) do update set last_read_at = now();
  if not coalesce((select ghost_mode from profiles where id = auth.uid()), false) then
    update conversation_members set seen_at = now() where conversation_id = p_conv and user_id = auth.uid();
  end if;
end $$;

create or replace function public.get_inbox()
returns table(conversation_id uuid, is_group boolean, title text, my_status text, is_locked boolean,
              last_message_at timestamptz, last_body text, last_media_type text, last_sender uuid,
              unread_count int, peer_id uuid, peer_username text, peer_full_name text, peer_avatar text,
              member_count int, member_names text)
language sql stable security definer set search_path = public as $$
  select c.id, c.is_group, c.title, m.status, m.is_locked, c.last_message_at,
         lm.body, lm.media_type, lm.sender_id,
         (select count(*)::int from messages x where x.conversation_id = c.id and x.sender_id <> auth.uid()
            and x.created_at > coalesce(r.last_read_at, '-infinity'::timestamptz)),
         peer.id, peer.username, peer.full_name, peer.avatar_path,
         (select count(*)::int from conversation_members cm where cm.conversation_id = c.id),
         (select string_agg(pp.username, ', ' order by pp.username) from conversation_members cm
            join profiles pp on pp.id = cm.user_id where cm.conversation_id = c.id and cm.user_id <> auth.uid())
  from conversation_members m
  join conversations c on c.id = m.conversation_id
  left join conversation_reads r on r.conversation_id = c.id and r.user_id = auth.uid()
  left join lateral (select body, media_type, sender_id from messages
                      where conversation_id = c.id order by created_at desc limit 1) lm on true
  left join lateral (select pr.id, pr.username, pr.full_name, pr.avatar_path from conversation_members o
                       join profiles pr on pr.id = o.user_id
                      where o.conversation_id = c.id and o.user_id <> auth.uid() and not c.is_group limit 1) peer on true
  where m.user_id = auth.uid()
    and (c.is_group or c.last_message_at is not null)
  order by coalesce(c.last_message_at, c.created_at) desc;
$$;

-- Locked chats PIN (bcrypt hash, never readable by clients)
create or replace function public.has_lock_pin()
returns boolean language sql stable security definer set search_path = public as $$
  select lock_pin_hash is not null from user_private where user_id = auth.uid();
$$;
create or replace function public.set_lock_pin(p_old text, p_new text)
returns void language plpgsql security definer set search_path = public, extensions as $$
declare v_hash text;
begin
  if p_new !~ '^[0-9]{4,8}$' then raise exception 'PIN must be 4 to 8 digits'; end if;
  select lock_pin_hash into v_hash from user_private where user_id = auth.uid();
  if v_hash is not null and (p_old is null or crypt(p_old, v_hash) <> v_hash) then
    raise exception 'current PIN is incorrect';
  end if;
  update user_private set lock_pin_hash = crypt(p_new, gen_salt('bf')) where user_id = auth.uid();
end $$;
create or replace function public.verify_lock_pin(p_pin text)
returns boolean language plpgsql stable security definer set search_path = public, extensions as $$
declare v_hash text;
begin
  select lock_pin_hash into v_hash from user_private where user_id = auth.uid();
  return v_hash is not null and crypt(p_pin, v_hash) = v_hash;
end $$;

-- =========================================================
-- NOTIFICATIONS
-- =========================================================
create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  actor_id uuid not null references public.profiles on delete cascade,
  type text not null check (type in ('like','comment','follow','follow_request','follow_accept')),
  post_id uuid references public.posts on delete cascade,
  body text,
  is_read boolean not null default false,
  created_at timestamptz not null default now()
);
create index notifications_user_idx on public.notifications (user_id, created_at desc);
alter table public.notifications enable row level security;
create policy "own notifications" on public.notifications for select to authenticated using (user_id = auth.uid());
create policy "mark own read" on public.notifications for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "delete own notifications" on public.notifications for delete to authenticated using (user_id = auth.uid());

create or replace function public.notify_like() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_author uuid;
begin
  select author_id into v_author from posts where id = new.post_id;
  if v_author <> new.user_id and (select notif_likes from profiles where id = v_author) then
    insert into notifications (user_id, actor_id, type, post_id) values (v_author, new.user_id, 'like', new.post_id);
  end if;
  return new;
end $$;
create trigger likes_notify after insert on public.likes for each row execute function public.notify_like();

create or replace function public.notify_comment() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_author uuid;
begin
  select author_id into v_author from posts where id = new.post_id;
  if v_author <> new.author_id and (select notif_comments from profiles where id = v_author) then
    insert into notifications (user_id, actor_id, type, post_id, body)
    values (v_author, new.author_id, 'comment', new.post_id, left(new.body, 120));
  end if;
  return new;
end $$;
create trigger comments_notify after insert on public.comments for each row execute function public.notify_comment();

create or replace function public.notify_follow() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.status = 'pending' then
      insert into notifications (user_id, actor_id, type) values (new.following_id, new.follower_id, 'follow_request');
    elsif (select notif_follows from profiles where id = new.following_id) then
      insert into notifications (user_id, actor_id, type) values (new.following_id, new.follower_id, 'follow');
    end if;
  elsif tg_op = 'UPDATE' and old.status = 'pending' and new.status = 'accepted' then
    delete from notifications where user_id = new.following_id and actor_id = new.follower_id and type = 'follow_request';
    if (select notif_follows from profiles where id = new.follower_id) then
      insert into notifications (user_id, actor_id, type) values (new.follower_id, new.following_id, 'follow_accept');
    end if;
  end if;
  return new;
end $$;
create trigger follows_notify after insert or update on public.follows for each row execute function public.notify_follow();

create or replace function public.follows_cleanup() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from notifications where user_id = old.following_id and actor_id = old.follower_id and type = 'follow_request';
  return old;
end $$;
create trigger follows_after_delete after delete on public.follows for each row execute function public.follows_cleanup();

-- =========================================================
-- PERIOD TRACKER (owner-only)
-- =========================================================
create table public.period_entries (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  start_date date not null,
  end_date date,
  flow text check (flow in ('light','medium','heavy')),
  note text check (char_length(note) <= 300),
  created_at timestamptz not null default now(),
  check (end_date is null or end_date >= start_date)
);
create index period_user_idx on public.period_entries (user_id, start_date desc);
alter table public.period_entries enable row level security;
create policy "own period entries" on public.period_entries for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- =========================================================
-- REALTIME
-- =========================================================
alter publication supabase_realtime add table public.messages;
alter publication supabase_realtime add table public.conversation_members;
alter publication supabase_realtime add table public.notifications;

-- =========================================================
-- STORAGE: private bucket, files under <user id>/..., signed URLs
-- =========================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('media', 'media', false, 52428800,
        array['image/jpeg','image/png','image/webp','image/gif','video/mp4','video/webm','video/quicktime',
              'audio/mpeg','audio/mp4','audio/aac','audio/ogg','audio/webm','audio/wav','audio/x-m4a'])
on conflict (id) do nothing;

create policy "media read for signed-in users" on storage.objects for select to authenticated
  using (bucket_id = 'media');
create policy "media upload to own folder" on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "media delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);

-- Lock down function execution to signed-in users
revoke execute on function public.feed_posts, public.profile_stats, public.story_tray, public.start_direct,
  public.create_group, public.add_group_members, public.mark_read, public.get_inbox, public.has_lock_pin,
  public.set_lock_pin, public.verify_lock_pin, public.can_view, public.is_member from anon, public;
grant execute on function public.feed_posts, public.profile_stats, public.story_tray, public.start_direct,
  public.create_group, public.add_group_members, public.mark_read, public.get_inbox, public.has_lock_pin,
  public.set_lock_pin, public.verify_lock_pin, public.can_view, public.is_member to authenticated;

-- =========================================================
-- LOCKDOWN (applied after initial release)
-- =========================================================
revoke execute on function public.handle_new_user(), public.follows_set_status(), public.profiles_after_privacy_change(),
  public.notes_single_active(), public.messages_after_insert(), public.notify_like(), public.notify_comment(),
  public.notify_follow(), public.follows_cleanup() from public, anon, authenticated;

-- Server-controlled timestamps (clients cannot backdate or extend expiry)
create or replace function public.force_server_times()
returns trigger language plpgsql set search_path = public as $$
begin
  new.created_at := now();
  if tg_table_name in ('stories','notes') then new.expires_at := now() + interval '24 hours'; end if;
  return new;
end $$;
revoke execute on function public.force_server_times() from public, anon, authenticated;
create trigger posts_server_time before insert on public.posts for each row execute function public.force_server_times();
create trigger comments_server_time before insert on public.comments for each row execute function public.force_server_times();
create trigger likes_server_time before insert on public.likes for each row execute function public.force_server_times();
create trigger stories_server_time before insert on public.stories for each row execute function public.force_server_times();
create trigger notes_server_time before insert on public.notes for each row execute function public.force_server_times();
create trigger messages_server_time before insert on public.messages for each row execute function public.force_server_times();
create trigger period_server_time before insert on public.period_entries for each row execute function public.force_server_times();
create or replace function public.story_views_server_time()
returns trigger language plpgsql set search_path = public as $$
begin new.viewed_at := now(); return new; end $$;
revoke execute on function public.story_views_server_time() from public, anon, authenticated;
create trigger story_views_server_time before insert on public.story_views for each row execute function public.story_views_server_time();

-- Only the columns users are meant to change
revoke update on public.posts from authenticated, anon;
grant update (caption) on public.posts to authenticated;
revoke update on public.follows from authenticated, anon;
grant update (status) on public.follows to authenticated;
revoke update on public.conversations from authenticated, anon;
grant update (title) on public.conversations to authenticated;
revoke update on public.conversation_members from authenticated, anon;
grant update (status, is_locked) on public.conversation_members to authenticated;
revoke update on public.notifications from authenticated, anon;
grant update (is_read) on public.notifications to authenticated;
revoke update on public.profiles from authenticated, anon;
grant update (username, full_name, bio, avatar_path, is_private, ghost_mode, dm_font, dm_theme,
  notif_likes, notif_comments, notif_follows, notif_messages) on public.profiles to authenticated;
revoke update on public.period_entries from authenticated, anon;
grant update (start_date, end_date, flow, note) on public.period_entries to authenticated;

create or replace function public.mark_read(p_conv uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_ts timestamptz;
begin
  if not public.is_member(p_conv) then raise exception 'not a member'; end if;
  select greatest(now(), coalesce(max(created_at), now())) into v_ts from messages where conversation_id = p_conv;
  insert into conversation_reads (conversation_id, user_id, last_read_at) values (p_conv, auth.uid(), v_ts)
  on conflict (conversation_id, user_id) do update set last_read_at = excluded.last_read_at;
  if not coalesce((select ghost_mode from profiles where id = auth.uid()), false) then
    update conversation_members set seen_at = v_ts where conversation_id = p_conv and user_id = auth.uid();
  end if;
end $$;

-- =========================================================
-- HIGHLIGHTS (saved stories on the profile, kept after the 24h expiry)
-- =========================================================
create table public.highlights (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references public.profiles on delete cascade,
  title text not null check (char_length(trim(title)) between 1 and 30),
  cover_story_id uuid references public.stories on delete set null,
  created_at timestamptz not null default now()
);
create index highlights_owner_idx on public.highlights (owner_id, created_at);
alter table public.highlights enable row level security;
create policy "highlights visible" on public.highlights for select to authenticated using (public.can_view(owner_id));
create policy "create own highlight" on public.highlights for insert to authenticated with check (owner_id = auth.uid());
create policy "edit own highlight" on public.highlights for update to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy "delete own highlight" on public.highlights for delete to authenticated using (owner_id = auth.uid());
revoke update on public.highlights from authenticated, anon;
grant update (title, cover_story_id) on public.highlights to authenticated;
create trigger highlights_server_time before insert on public.highlights for each row execute function public.force_server_times();

create table public.highlight_items (
  highlight_id uuid not null references public.highlights on delete cascade,
  story_id uuid not null references public.stories on delete cascade,
  position int not null default 0,
  primary key (highlight_id, story_id)
);
alter table public.highlight_items enable row level security;
create policy "items visible with highlight" on public.highlight_items for select to authenticated
  using (exists (select 1 from highlights h where h.id = highlight_id));
create policy "add own stories to own highlight" on public.highlight_items for insert to authenticated
  with check (exists (select 1 from highlights h where h.id = highlight_id and h.owner_id = auth.uid())
          and exists (select 1 from stories s where s.id = story_id and s.author_id = auth.uid()));
create policy "remove from own highlight" on public.highlight_items for delete to authenticated
  using (exists (select 1 from highlights h where h.id = highlight_id and h.owner_id = auth.uid()));

create or replace function public.profile_highlights(p_user uuid)
returns table(id uuid, title text, cover_path text, cover_type text, item_count int)
language sql stable security definer set search_path = public as $$
  select h.id, h.title, cov.media_path, cov.media_type,
         (select count(*)::int from highlight_items i where i.highlight_id = h.id)
  from highlights h
  left join lateral (
    select s.media_path, s.media_type from stories s
    where s.id = coalesce(h.cover_story_id,
      (select i.story_id from highlight_items i where i.highlight_id = h.id order by i.position limit 1))
  ) cov on true
  where h.owner_id = p_user and public.can_view(p_user)
    and exists (select 1 from highlight_items i where i.highlight_id = h.id)
  order by h.created_at;
$$;

create or replace function public.highlight_stories(p_highlight uuid)
returns table(id uuid, author_id uuid, media_path text, media_type text, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select s.id, s.author_id, s.media_path, s.media_type, s.created_at
  from highlights h join highlight_items i on i.highlight_id = h.id join stories s on s.id = i.story_id
  where h.id = p_highlight and public.can_view(h.owner_id)
  order by i.position, s.created_at;
$$;
revoke execute on function public.profile_highlights(uuid), public.highlight_stories(uuid) from public, anon;
grant execute on function public.profile_highlights(uuid), public.highlight_stories(uuid) to authenticated;

-- =========================================================
-- PROFILE EXTRAS (location, link, profile music) + private gender
-- =========================================================
alter table public.profiles
  add column location text check (char_length(location) <= 60),
  add column website text check (website ~ '^https?://[^\s<>"]+$' and char_length(website) <= 200),
  add column music_path text,
  add column music_title text check (char_length(music_title) <= 80),
  add column music_artist text check (char_length(music_artist) <= 80);
alter table public.profiles
  add constraint profiles_music_own check (music_path is null or music_path like id::text || '/%'),
  add constraint profiles_avatar_own check (avatar_path is null or avatar_path like id::text || '/%'),
  add constraint profiles_music_title check (music_path is null or music_title is not null);
grant update (location, website, music_path, music_title, music_artist) on public.profiles to authenticated;
alter table public.user_private add column gender text check (gender in ('male','female'));
grant select (gender) on public.user_private to authenticated;
grant update (gender) on public.user_private to authenticated;

-- =========================================================
-- CLOSE FRIENDS + STORY LAYERS (overlay, filter, music, audience)
-- =========================================================
create table public.close_friends (
  owner_id uuid not null default auth.uid() references public.profiles on delete cascade,
  friend_id uuid not null references public.profiles on delete cascade,
  created_at timestamptz not null default now(),
  primary key (owner_id, friend_id),
  check (owner_id <> friend_id)
);
alter table public.close_friends enable row level security;
create policy "own close friends list" on public.close_friends for select to authenticated using (owner_id = auth.uid());
create policy "add to own list" on public.close_friends for insert to authenticated with check (owner_id = auth.uid());
create policy "remove from own list" on public.close_friends for delete to authenticated using (owner_id = auth.uid());
create or replace function public.is_close_friend(p_owner uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from close_friends where owner_id = p_owner and friend_id = auth.uid());
$$;
revoke execute on function public.is_close_friend(uuid) from public, anon;
grant execute on function public.is_close_friend(uuid) to authenticated;
alter table public.stories
  add column audience text not null default 'all' check (audience in ('all','close_friends')),
  add column overlay_path text,
  add column filter text check (filter in ('normal','vivid','warm','cool','mono','noir','fade','vintage')),
  add column music_path text,
  add column music_title text check (char_length(music_title) <= 80),
  add constraint stories_own_files check (
    media_path like author_id::text || '/%'
    and (overlay_path is null or overlay_path like author_id::text || '/%')
    and (music_path is null or music_path like author_id::text || '/%'));
drop policy "active stories visible" on public.stories;
create policy "active stories visible" on public.stories for select to authenticated
  using (author_id = auth.uid()
     or (expires_at > now() and public.can_view(author_id)
         and (audience = 'all' or public.is_close_friend(author_id))));
drop function public.story_tray();
create function public.story_tray()
returns table(author_id uuid, username text, avatar_path text, latest timestamptz, has_unseen boolean, has_close boolean)
language sql stable security invoker set search_path = public as $$
  select s.author_id, pr.username, pr.avatar_path, max(s.created_at),
         bool_or(not exists (select 1 from story_views v where v.story_id = s.id and v.viewer_id = auth.uid())),
         bool_or(s.audience = 'close_friends')
  from stories s join profiles pr on pr.id = s.author_id
  where s.expires_at > now()
    and (s.author_id = auth.uid() or exists (select 1 from follows f where f.follower_id = auth.uid()
         and f.following_id = s.author_id and f.status = 'accepted'))
  group by s.author_id, pr.username, pr.avatar_path
  order by (s.author_id = auth.uid()) desc, 5 desc, 4 desc;
$$;
revoke execute on function public.story_tray() from public, anon;
grant execute on function public.story_tray() to authenticated;

drop function public.highlight_stories(uuid);
create function public.highlight_stories(p_highlight uuid)
returns table(id uuid, author_id uuid, media_path text, media_type text, created_at timestamptz,
              overlay_path text, filter text, music_path text, music_title text, audience text)
language sql stable security definer set search_path = public as $$
  select s.id, s.author_id, s.media_path, s.media_type, s.created_at, s.overlay_path, s.filter, s.music_path, s.music_title, s.audience
  from highlights h join highlight_items i on i.highlight_id = h.id join stories s on s.id = i.story_id
  where h.id = p_highlight and public.can_view(h.owner_id)
    and (s.audience = 'all' or h.owner_id = auth.uid() or public.is_close_friend(h.owner_id))
  order by i.position, s.created_at;
$$;
revoke execute on function public.highlight_stories(uuid) from public, anon;
grant execute on function public.highlight_stories(uuid) to authenticated;

create or replace function public.profile_highlights(p_user uuid)
returns table(id uuid, title text, cover_path text, cover_type text, item_count int)
language sql stable security definer set search_path = public as $$
  with vis as (
    select i.highlight_id, i.story_id, i.position, s.media_path, s.media_type
    from highlight_items i join stories s on s.id = i.story_id
    where s.audience = 'all' or p_user = auth.uid() or public.is_close_friend(p_user)
  )
  select h.id, h.title,
         coalesce(c.media_path, f.media_path), coalesce(c.media_type, f.media_type),
         (select count(*)::int from vis where vis.highlight_id = h.id)
  from highlights h
  left join vis c on c.highlight_id = h.id and c.story_id = h.cover_story_id
  left join lateral (select media_path, media_type from vis where vis.highlight_id = h.id order by position limit 1) f on true
  where h.owner_id = p_user and public.can_view(p_user)
    and exists (select 1 from vis where vis.highlight_id = h.id)
  order by h.created_at;
$$;

-- =========================================================
-- NOTES V2: location, close friends audience, emoji reactions
-- =========================================================
alter table public.notes
  add column audience text not null default 'all' check (audience in ('all','close_friends')),
  add column location_name text check (char_length(location_name) <= 60),
  drop constraint notes_check,
  add constraint notes_has_content check (body <> '' or image_path is not null or audio_path is not null or location_name is not null),
  add constraint notes_own_files check ((image_path is null or image_path like author_id::text || '/%')
                                   and (audio_path is null or audio_path like author_id::text || '/%'));
drop policy "notes visible" on public.notes;
create policy "notes visible" on public.notes for select to authenticated
  using (author_id = auth.uid()
     or (expires_at > now() and public.can_view(author_id)
         and (audience = 'all' or public.is_close_friend(author_id))));
create table public.note_reactions (
  note_id uuid not null references public.notes on delete cascade,
  user_id uuid not null default auth.uid() references public.profiles on delete cascade,
  emoji text not null check (emoji in ('❤️','😂','😮','😢','😍','🔥','👏','😡')),
  created_at timestamptz not null default now(),
  primary key (note_id, user_id)
);
alter table public.note_reactions enable row level security;
create policy "see own or reactions on my note" on public.note_reactions for select to authenticated
  using (user_id = auth.uid() or exists (select 1 from notes n where n.id = note_id and n.author_id = auth.uid()));
create policy "react to visible notes" on public.note_reactions for insert to authenticated
  with check (user_id = auth.uid() and exists (select 1 from notes n where n.id = note_id and n.author_id <> auth.uid()));
create policy "change own reaction" on public.note_reactions for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "remove own reaction" on public.note_reactions for delete to authenticated using (user_id = auth.uid());
revoke update on public.note_reactions from authenticated, anon;
grant update (emoji) on public.note_reactions to authenticated;
create trigger note_reactions_server_time before insert on public.note_reactions for each row execute function public.force_server_times();
alter table public.notifications drop constraint notifications_type_check,
  add constraint notifications_type_check check (type in ('like','comment','follow','follow_request','follow_accept','note_reaction'));
create or replace function public.notify_note_reaction() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_author uuid;
begin
  select author_id into v_author from notes where id = new.note_id;
  if v_author is null or v_author = new.user_id then return new; end if;
  delete from notifications where user_id = v_author and actor_id = new.user_id and type = 'note_reaction';
  insert into notifications (user_id, actor_id, type, body) values (v_author, new.user_id, 'note_reaction', new.emoji);
  return new;
end $$;
revoke execute on function public.notify_note_reaction() from public, anon, authenticated;
create trigger note_reactions_notify after insert or update of emoji on public.note_reactions
  for each row execute function public.notify_note_reaction();

-- =========================================================
-- CALLS (voice/video) + CHAT SETTINGS
-- =========================================================
create or replace function public.direct_conversation(p_other uuid)
returns uuid language sql stable security definer set search_path = public as $$
  select c.id from conversations c
    join conversation_members a on a.conversation_id = c.id and a.user_id = auth.uid() and a.status = 'accepted'
    join conversation_members b on b.conversation_id = c.id and b.user_id = p_other and b.status = 'accepted'
   where not c.is_group limit 1;
$$;
revoke execute on function public.direct_conversation(uuid) from public, anon;
grant execute on function public.direct_conversation(uuid) to authenticated;

create table public.calls (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations on delete cascade,
  caller_id uuid not null default auth.uid() references public.profiles on delete cascade,
  callee_id uuid not null references public.profiles on delete cascade,
  video boolean not null default false,
  status text not null default 'ringing' check (status in ('ringing','accepted','declined','missed','ended','busy','failed')),
  created_at timestamptz not null default now(),
  answered_at timestamptz,
  ended_at timestamptz,
  check (caller_id <> callee_id)
);
create index calls_callee_idx on public.calls (callee_id, created_at desc);
alter table public.calls enable row level security;
create policy "participants see call" on public.calls for select to authenticated using (auth.uid() in (caller_id, callee_id));
create policy "call chat partners" on public.calls for insert to authenticated
  with check (caller_id = auth.uid() and status = 'ringing' and conversation_id = public.direct_conversation(callee_id));
create policy "participants update call" on public.calls for update to authenticated
  using (auth.uid() in (caller_id, callee_id)) with check (auth.uid() in (caller_id, callee_id));
revoke update on public.calls from authenticated, anon;
grant update (status) on public.calls to authenticated;

create or replace function public.calls_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now(); new.answered_at := null; new.ended_at := null; new.status := 'ringing';
    return new;
  end if;
  if old.status not in ('ringing','accepted') then raise exception 'call already finished'; end if;
  if new.status = 'accepted' then
    if old.status <> 'ringing' or auth.uid() <> old.callee_id then raise exception 'only the person called can answer'; end if;
    new.answered_at := now();
  elsif new.status in ('declined','busy') then
    if old.status <> 'ringing' or auth.uid() <> old.callee_id then raise exception 'not allowed'; end if;
    new.ended_at := now();
  elsif new.status = 'missed' then
    if old.status <> 'ringing' then raise exception 'not allowed'; end if;
    new.ended_at := now();
  elsif new.status in ('ended','failed') then
    new.ended_at := now();
  elsif new.status = 'ringing' then
    raise exception 'not allowed';
  end if;
  return new;
end $$;
revoke execute on function public.calls_guard() from public, anon, authenticated;
create trigger calls_guard before insert or update on public.calls for each row execute function public.calls_guard();
alter publication supabase_realtime add table public.calls;

create or replace function public.is_call_participant(p_topic text)
returns boolean language sql stable security definer set search_path = public as $$
  select p_topic ~ '^call:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     and exists (select 1 from calls where id = substring(p_topic from 6)::uuid
                 and auth.uid() in (caller_id, callee_id)
                 and created_at > now() - interval '6 hours');
$$;
revoke execute on function public.is_call_participant(text) from public, anon;
grant execute on function public.is_call_participant(text) to authenticated;
create policy "call participants receive signals" on realtime.messages for select to authenticated
  using (extension = 'broadcast' and public.is_call_participant(realtime.topic()));
create policy "call participants send signals" on realtime.messages for insert to authenticated
  with check (extension = 'broadcast' and public.is_call_participant(realtime.topic()));

alter table public.messages
  add column call_id uuid references public.calls on delete set null,
  drop constraint messages_check,
  add constraint messages_has_content check (body <> '' or media_path is not null or shared_post_id is not null or call_id is not null);

alter table public.conversation_members
  add column muted boolean not null default false,
  add column theme text check (theme in ('default','midnight','forest','sand','rose')),
  add column font text check (font in ('system','serif','mono','rounded'));
grant update (muted, theme, font) on public.conversation_members to authenticated;

drop function public.get_inbox();
create function public.get_inbox()
returns table(conversation_id uuid, is_group boolean, title text, my_status text, is_locked boolean, is_muted boolean,
              last_message_at timestamptz, last_body text, last_media_type text, last_sender uuid, last_call_id uuid,
              unread_count int, peer_id uuid, peer_username text, peer_full_name text, peer_avatar text,
              member_count int, member_names text)
language sql stable security definer set search_path = public as $$
  select c.id, c.is_group, c.title, m.status, m.is_locked, m.muted, c.last_message_at,
         lm.body, lm.media_type, lm.sender_id, lm.call_id,
         (select count(*)::int from messages x where x.conversation_id = c.id and x.sender_id <> auth.uid()
            and x.created_at > coalesce(r.last_read_at, '-infinity'::timestamptz)),
         peer.id, peer.username, peer.full_name, peer.avatar_path,
         (select count(*)::int from conversation_members cm where cm.conversation_id = c.id),
         (select string_agg(pp.username, ', ' order by pp.username) from conversation_members cm
            join profiles pp on pp.id = cm.user_id where cm.conversation_id = c.id and cm.user_id <> auth.uid())
  from conversation_members m
  join conversations c on c.id = m.conversation_id
  left join conversation_reads r on r.conversation_id = c.id and r.user_id = auth.uid()
  left join lateral (select body, media_type, sender_id, call_id from messages
                      where conversation_id = c.id order by created_at desc limit 1) lm on true
  left join lateral (select pr.id, pr.username, pr.full_name, pr.avatar_path from conversation_members o
                       join profiles pr on pr.id = o.user_id
                      where o.conversation_id = c.id and o.user_id <> auth.uid() and not c.is_group limit 1) peer on true
  where m.user_id = auth.uid()
    and (c.is_group or c.last_message_at is not null)
  order by coalesce(c.last_message_at, c.created_at) desc;
$$;
revoke execute on function public.get_inbox() from public, anon;
grant execute on function public.get_inbox() to authenticated;

-- =========================================================
-- FAVORITES + extra feed scopes (favorites, close, friends)
-- =========================================================
create table public.favorites (
  owner_id uuid not null default auth.uid() references public.profiles on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  created_at timestamptz not null default now(),
  primary key (owner_id, user_id),
  check (owner_id <> user_id)
);
alter table public.favorites enable row level security;
create policy "own favorites" on public.favorites for select to authenticated using (owner_id = auth.uid());
create policy "add favorite" on public.favorites for insert to authenticated with check (owner_id = auth.uid());
create policy "remove favorite" on public.favorites for delete to authenticated using (owner_id = auth.uid());
-- feed_posts() gained scopes: 'favorites' (my favorites), 'close' (my close friends list),
-- 'friends' (people I follow who follow me back). Full body: migration favorites_and_feed_scopes.

-- =========================================================
-- CLOSET (private wardrobe items)
-- =========================================================
create table public.closet_items (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references public.profiles on delete cascade,
  image_path text not null,
  category text not null check (category in ('top','bottom','dress','outerwear','shoes','accessory','bag','sport')),
  name text check (char_length(name) <= 60),
  created_at timestamptz not null default now(),
  constraint closet_own_file check (image_path like owner_id::text || '/%')
);
create index closet_owner_idx on public.closet_items (owner_id, created_at desc);
alter table public.closet_items enable row level security;
create policy "own closet read" on public.closet_items for select to authenticated using (owner_id = auth.uid());
create policy "own closet add" on public.closet_items for insert to authenticated with check (owner_id = auth.uid());
create policy "own closet edit" on public.closet_items for update to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy "own closet delete" on public.closet_items for delete to authenticated using (owner_id = auth.uid());
revoke update on public.closet_items from authenticated, anon;
grant update (category, name) on public.closet_items to authenticated;
create trigger closet_server_time before insert on public.closet_items for each row execute function public.force_server_times();

-- =========================================================
-- AI STYLIST: style profile, item descriptions, daily suggestions
-- Server code: supabase/functions/stylist (needs ANTHROPIC_API_KEY secret)
-- =========================================================
create table public.style_profiles (
  user_id uuid primary key default auth.uid() references public.profiles on delete cascade,
  height_cm int not null check (height_cm between 100 and 250),
  weight_kg numeric(5,1) not null check (weight_kg between 25 and 300),
  styles text[] not null default '{}' check (cardinality(styles) <= 8),
  vibes text[] not null default '{}' check (cardinality(vibes) <= 8),
  hair_color text check (char_length(hair_color) <= 30),
  eye_color text check (char_length(eye_color) <= 30),
  skin_tone text check (char_length(skin_tone) <= 30),
  body_shape text check (char_length(body_shape) <= 30),
  fit text check (char_length(fit) <= 30),
  fav_colors text[] not null default '{}' check (cardinality(fav_colors) <= 12),
  avoid_colors text[] not null default '{}' check (cardinality(avoid_colors) <= 12),
  photo_path text,
  ai_notes text,
  updated_at timestamptz not null default now(),
  constraint style_photo_own check (photo_path is null or photo_path like user_id::text || '/%')
);
alter table public.style_profiles enable row level security;
create policy "own style profile read" on public.style_profiles for select to authenticated using (user_id = auth.uid());
create policy "own style profile create" on public.style_profiles for insert to authenticated with check (user_id = auth.uid());
create policy "own style profile edit" on public.style_profiles for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own style profile delete" on public.style_profiles for delete to authenticated using (user_id = auth.uid());
revoke update on public.style_profiles from authenticated, anon;
grant update (height_cm, weight_kg, styles, vibes, hair_color, eye_color, skin_tone, body_shape, fit, fav_colors, avoid_colors, photo_path)
  on public.style_profiles to authenticated;
create or replace function public.style_profiles_touch() returns trigger
language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  if tg_op = 'INSERT' then new.ai_notes := null;
  elsif new.photo_path is distinct from old.photo_path then new.ai_notes := null;
  end if;
  return new;
end $$;
revoke execute on function public.style_profiles_touch() from public, anon, authenticated;
create trigger style_profiles_touch before insert or update on public.style_profiles for each row execute function public.style_profiles_touch();
alter table public.closet_items add column ai_desc jsonb;
create table public.closet_suggestions (
  user_id uuid not null references public.profiles on delete cascade,
  day date not null,
  outfits jsonb not null,
  generations int not null default 1,
  created_at timestamptz not null default now(),
  primary key (user_id, day)
);
alter table public.closet_suggestions enable row level security;
create policy "own suggestions" on public.closet_suggestions for select to authenticated using (user_id = auth.uid());
create or replace function public.closet_changed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from closet_suggestions where user_id = coalesce(new.owner_id, old.owner_id) and day >= current_date - 1;
  return coalesce(new, old);
end $$;
revoke execute on function public.closet_changed() from public, anon, authenticated;
create trigger closet_items_changed after insert or delete or update of category on public.closet_items
  for each row execute function public.closet_changed();
create or replace function public.style_changed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from closet_suggestions where user_id = new.user_id and day >= current_date - 1;
  return new;
end $$;
revoke execute on function public.style_changed() from public, anon, authenticated;
create trigger style_profiles_changed after insert or update on public.style_profiles
  for each row execute function public.style_changed();

-- AI stylist chat (private per user; written only by the stylist edge function)
create table public.stylist_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  role text not null check (role in ('user','assistant')),
  body text not null check (char_length(body) between 1 and 4000),
  item_ids uuid[] not null default '{}',
  created_at timestamptz not null default now()
);
create index stylist_messages_user_idx on public.stylist_messages (user_id, created_at);
alter table public.stylist_messages enable row level security;
create policy "own stylist chat read" on public.stylist_messages for select to authenticated using (user_id = auth.uid());
create policy "own stylist chat clear" on public.stylist_messages for delete to authenticated using (user_id = auth.uid());

-- Reels: saves, reposts, interest signals, reports
create table public.saves (
  user_id uuid not null default auth.uid() references public.profiles on delete cascade,
  post_id uuid not null references public.posts on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, post_id)
);
alter table public.saves enable row level security;
create policy "own saves read" on public.saves for select to authenticated using (user_id = auth.uid());
create policy "save as self" on public.saves for insert to authenticated
  with check (user_id = auth.uid() and exists (select 1 from posts p where p.id = post_id));
create policy "unsave own" on public.saves for delete to authenticated using (user_id = auth.uid());

create table public.reposts (
  user_id uuid not null default auth.uid() references public.profiles on delete cascade,
  post_id uuid not null references public.posts on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, post_id)
);
create index reposts_post_idx on public.reposts (post_id);
alter table public.reposts enable row level security;
create policy "reposts visible" on public.reposts for select to authenticated
  using (public.can_view(user_id) and exists (select 1 from posts p where p.id = post_id));
create policy "repost as self" on public.reposts for insert to authenticated
  with check (user_id = auth.uid() and exists (select 1 from posts p where p.id = post_id and p.author_id <> auth.uid()));
create policy "unrepost own" on public.reposts for delete to authenticated using (user_id = auth.uid());

create table public.reel_feedback (
  user_id uuid not null default auth.uid() references public.profiles on delete cascade,
  post_id uuid not null references public.posts on delete cascade,
  interested boolean not null,
  created_at timestamptz not null default now(),
  primary key (user_id, post_id)
);
alter table public.reel_feedback enable row level security;
create policy "own feedback read" on public.reel_feedback for select to authenticated using (user_id = auth.uid());
create policy "feedback as self" on public.reel_feedback for insert to authenticated
  with check (user_id = auth.uid() and exists (select 1 from posts p where p.id = post_id));
create policy "feedback update own" on public.reel_feedback for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "feedback delete own" on public.reel_feedback for delete to authenticated using (user_id = auth.uid());

create table public.reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null default auth.uid() references public.profiles on delete cascade,
  post_id uuid not null references public.posts on delete cascade,
  reason text not null check (reason in ('spam','nudity','violence','hate','bullying','false_info','scam','self_harm','ip','other')),
  details text check (char_length(details) <= 500),
  created_at timestamptz not null default now(),
  unique (reporter_id, post_id)
);
alter table public.reports enable row level security;
create policy "own reports read" on public.reports for select to authenticated using (reporter_id = auth.uid());
create policy "report as self" on public.reports for insert to authenticated
  with check (reporter_id = auth.uid() and exists (select 1 from posts p where p.id = post_id and p.author_id <> auth.uid()));

-- Repost notifications
alter table public.notifications drop constraint notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (type in ('like','comment','follow','follow_request','follow_accept','note_reaction','repost'));
create or replace function public.notify_repost() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_author uuid;
begin
  select author_id into v_author from posts where id = new.post_id;
  if v_author <> new.user_id then
    insert into notifications (user_id, actor_id, type, post_id) values (v_author, new.user_id, 'repost', new.post_id);
  end if;
  return new;
end $$;
create trigger reposts_notify after insert on public.reposts for each row execute function public.notify_repost();
revoke execute on function public.notify_repost from anon, public, authenticated;

-- feed_posts gains saved/reposted/repost_count, 'saved' and 'user_reposts' scopes,
-- and the reels feed skips reels you reported or marked not interested (and authors you said no to twice)
drop function public.feed_posts(text, timestamptz, integer, uuid, uuid);
create function public.feed_posts(p_scope text, p_before timestamptz default null, p_limit integer default 12, p_user uuid default null, p_post uuid default null)
returns table(id uuid, author_id uuid, kind text, caption text, media jsonb, created_at timestamptz, username text, full_name text, avatar_path text,
  like_count integer, comment_count integer, liked boolean, repost_count integer, reposted boolean, saved boolean)
language sql stable set search_path to 'public' as $$
  select p.id, p.author_id, p.kind, p.caption, p.media, p.created_at,
         pr.username, pr.full_name, pr.avatar_path,
         (select count(*)::int from likes l where l.post_id = p.id),
         (select count(*)::int from comments c where c.post_id = p.id),
         exists (select 1 from likes l where l.post_id = p.id and l.user_id = auth.uid()),
         (select count(*)::int from reposts r where r.post_id = p.id),
         exists (select 1 from reposts r where r.post_id = p.id and r.user_id = auth.uid()),
         exists (select 1 from saves s where s.post_id = p.id and s.user_id = auth.uid())
  from posts p join profiles pr on pr.id = p.author_id
  where (p_before is null or p.created_at < p_before)
    and case p_scope
      when 'following' then p.author_id = auth.uid() or exists (
             select 1 from follows f where f.follower_id = auth.uid()
               and f.following_id = p.author_id and f.status = 'accepted')
      when 'favorites' then exists (select 1 from favorites fv where fv.owner_id = auth.uid() and fv.user_id = p.author_id)
      when 'close' then exists (select 1 from close_friends cf where cf.owner_id = auth.uid() and cf.friend_id = p.author_id)
      when 'friends' then exists (select 1 from follows a where a.follower_id = auth.uid() and a.following_id = p.author_id and a.status = 'accepted')
                      and exists (select 1 from follows b where b.follower_id = p.author_id and b.following_id = auth.uid() and b.status = 'accepted')
      when 'explore' then p.author_id <> auth.uid()
      when 'reels'   then p.kind = 'reel'
             and not exists (select 1 from reel_feedback rf where rf.user_id = auth.uid() and rf.post_id = p.id and not rf.interested)
             and not exists (select 1 from reports rp where rp.reporter_id = auth.uid() and rp.post_id = p.id)
             and (select count(*) from reel_feedback rf join posts q on q.id = rf.post_id
                  where rf.user_id = auth.uid() and not rf.interested and q.author_id = p.author_id) < 2
      when 'user'    then p.author_id = p_user
      when 'user_reels' then p.author_id = p_user and p.kind = 'reel'
      when 'user_reposts' then exists (select 1 from reposts r where r.post_id = p.id and r.user_id = p_user)
      when 'saved'   then exists (select 1 from saves s where s.post_id = p.id and s.user_id = auth.uid())
      when 'single'  then p.id = p_post
      else false end
  order by p.created_at desc
  limit least(greatest(p_limit, 1), 50);
$$;
revoke execute on function public.feed_posts from anon, public;
grant execute on function public.feed_posts to authenticated;

-- Reposting your own reel is allowed (no notification is sent to yourself)
drop policy "repost as self" on public.reposts;
create policy "repost as self" on public.reposts for insert to authenticated
  with check (user_id = auth.uid() and exists (select 1 from posts p where p.id = post_id));

-- Music: songs saved to listen online (downloads for offline live on the device, in IndexedDB)
create table public.music_saves (
  user_id uuid not null default auth.uid() references public.profiles on delete cascade,
  track_id text not null check (char_length(track_id) between 3 and 300),
  track jsonb not null check (pg_column_size(track) < 4000),
  created_at timestamptz not null default now(),
  primary key (user_id, track_id)
);
alter table public.music_saves enable row level security;
create policy "own music saves read" on public.music_saves for select to authenticated using (user_id = auth.uid());
create policy "music save as self" on public.music_saves for insert to authenticated with check (user_id = auth.uid());
create policy "music unsave own" on public.music_saves for delete to authenticated using (user_id = auth.uid());

-- Music people publish on Lumen
create table public.music_tracks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references public.profiles on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 120),
  artist_name text not null check (char_length(btrim(artist_name)) between 1 and 80),
  genre text check (genre is null or char_length(genre) <= 30),
  duration numeric not null default 0 check (duration >= 0 and duration < 7200),
  audio_path text not null,
  cover_path text,
  allow_download boolean not null default true,
  rights_confirmed boolean not null check (rights_confirmed),
  created_at timestamptz not null default now(),
  check (split_part(audio_path, '/', 1) = owner_id::text),
  check (cover_path is null or split_part(cover_path, '/', 1) = owner_id::text)
);
create index music_tracks_created_idx on public.music_tracks (created_at desc);
alter table public.music_tracks enable row level security;
create policy "music tracks visible" on public.music_tracks for select to authenticated using (true);
create policy "publish own music" on public.music_tracks for insert to authenticated with check (owner_id = auth.uid());
create policy "edit own music" on public.music_tracks for update to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy "delete own music" on public.music_tracks for delete to authenticated using (owner_id = auth.uid());

create table public.music_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null default auth.uid() references public.profiles on delete cascade,
  track_id uuid not null references public.music_tracks on delete cascade,
  reason text not null check (reason in ('not_theirs','spam','hate','nudity','violence','other')),
  details text check (char_length(details) <= 500),
  created_at timestamptz not null default now(),
  unique (reporter_id, track_id)
);
alter table public.music_reports enable row level security;
create policy "own music reports read" on public.music_reports for select to authenticated using (reporter_id = auth.uid());
create policy "report music as self" on public.music_reports for insert to authenticated
  with check (reporter_id = auth.uid() and exists (select 1 from music_tracks t where t.id = track_id and t.owner_id <> auth.uid()));

-- Home (Pinterest-style): pins, boards, saved pins, reports
create table public.pins (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references public.profiles on delete cascade,
  image_path text not null,
  width int not null check (width between 1 and 20000),
  height int not null check (height between 1 and 20000),
  color text check (color ~ '^#[0-9a-fA-F]{6}$'),
  title text check (char_length(title) <= 100),
  description text check (char_length(description) <= 500),
  link text check (link is null or (char_length(link) <= 500 and link ~* '^https?://')),
  topic text check (topic is null or char_length(topic) <= 30),
  created_at timestamptz not null default now(),
  check (split_part(image_path, '/', 1) = owner_id::text)
);
create index pins_created_idx on public.pins (created_at desc);
create index pins_owner_idx on public.pins (owner_id, created_at desc);
alter table public.pins enable row level security;
create policy "pins visible" on public.pins for select to authenticated using (public.can_view(owner_id));
create policy "create own pins" on public.pins for insert to authenticated with check (owner_id = auth.uid());
create policy "edit own pins" on public.pins for update to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy "delete own pins" on public.pins for delete to authenticated using (owner_id = auth.uid());
create table public.boards (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references public.profiles on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 50),
  description text check (char_length(description) <= 300),
  secret boolean not null default false,
  created_at timestamptz not null default now(),
  unique (owner_id, name)
);
alter table public.boards enable row level security;
create policy "boards visible" on public.boards for select to authenticated
  using (owner_id = auth.uid() or (not secret and public.can_view(owner_id)));
create policy "create own boards" on public.boards for insert to authenticated with check (owner_id = auth.uid());
create policy "edit own boards" on public.boards for update to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy "delete own boards" on public.boards for delete to authenticated using (owner_id = auth.uid());
create table public.board_pins (
  board_id uuid not null references public.boards on delete cascade,
  pin_key text not null check (char_length(pin_key) between 3 and 200),
  pin jsonb not null check (pg_column_size(pin) < 4000),
  created_at timestamptz not null default now(),
  primary key (board_id, pin_key)
);
create index board_pins_board_idx on public.board_pins (board_id, created_at desc);
alter table public.board_pins enable row level security;
create policy "board pins visible" on public.board_pins for select to authenticated
  using (exists (select 1 from boards b where b.id = board_id));
create policy "save to own board" on public.board_pins for insert to authenticated
  with check (exists (select 1 from boards b where b.id = board_id and b.owner_id = auth.uid()));
create policy "remove from own board" on public.board_pins for delete to authenticated
  using (exists (select 1 from boards b where b.id = board_id and b.owner_id = auth.uid()));
create table public.pin_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null default auth.uid() references public.profiles on delete cascade,
  pin_id uuid not null references public.pins on delete cascade,
  reason text not null check (reason in ('spam','nudity','violence','hate','not_theirs','other')),
  created_at timestamptz not null default now(),
  unique (reporter_id, pin_id)
);
alter table public.pin_reports enable row level security;
create policy "own pin reports read" on public.pin_reports for select to authenticated using (reporter_id = auth.uid());
create policy "report pins as self" on public.pin_reports for insert to authenticated
  with check (reporter_id = auth.uid() and exists (select 1 from pins p where p.id = pin_id and p.owner_id <> auth.uid()));
-- A deleted pin disappears from every board it was saved to
create or replace function public.pins_remove_from_boards() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from board_pins where pin_key = 'lu:' || old.id::text;
  return old;
end $$;
revoke execute on function public.pins_remove_from_boards from anon, public, authenticated;
create trigger pins_remove_from_boards after delete on public.pins for each row execute function public.pins_remove_from_boards();
create index board_pins_key_idx on public.board_pins (pin_key);

-- Messages can carry a shared pin or song (a small snapshot), shown as a card in the chat
alter table public.messages add column share jsonb
  check (share is null or (pg_column_size(share) < 3000 and share->>'kind' in ('pin','track')));
alter table public.messages drop constraint messages_has_content;
alter table public.messages add constraint messages_has_content
  check ((body <> '') or media_path is not null or shared_post_id is not null or call_id is not null or share is not null);
grant insert (share) on public.messages to authenticated;
grant select (share) on public.messages to authenticated;
-- get_inbox now also returns last_share (the kind of the last shared item) for the preview line

-- Phone notifications (Web Push). The VAPID private key and the trigger secret live in Supabase Vault
-- (created with vault.create_secret, values not stored in this repository).
create extension if not exists pg_net with schema extensions;
create table public.push_subscriptions (
  endpoint text primary key check (char_length(endpoint) < 1000 and endpoint ~ '^https://'),
  user_id uuid not null default auth.uid() references public.profiles on delete cascade,
  p256dh text not null check (char_length(p256dh) < 200),
  auth text not null check (char_length(auth) < 100),
  created_at timestamptz not null default now()
);
create index push_subscriptions_user_idx on public.push_subscriptions (user_id);
alter table public.push_subscriptions enable row level security;
create policy "own push subscriptions" on public.push_subscriptions for select to authenticated using (user_id = (select auth.uid()));
create policy "add own push subscription" on public.push_subscriptions for insert to authenticated with check (user_id = (select auth.uid()));
create policy "update own push subscription" on public.push_subscriptions for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "remove own push subscription" on public.push_subscriptions for delete to authenticated using (user_id = (select auth.uid()));
-- select vault.create_secret('<vapid private key>', 'vapid_private');
-- select vault.create_secret('<vapid public key>', 'vapid_public');
-- select vault.create_secret('<random secret>', 'push_hook_secret');
create or replace function public.push_config() returns jsonb
language sql stable security definer set search_path = public, vault as $$
  select jsonb_object_agg(name, decrypted_secret) from vault.decrypted_secrets
  where name in ('vapid_private','vapid_public','push_hook_secret');
$$;
revoke execute on function public.push_config from public, anon, authenticated;
grant execute on function public.push_config to service_role;
create or replace function public.push_dispatch() returns trigger
language plpgsql security definer set search_path = public, vault, extensions as $$
declare v_secret text;
begin
  -- each table is checked on its own: a row only has its own table's fields
  if tg_table_name = 'calls' then
    if new.status <> 'ringing' then return new; end if;
  elsif tg_table_name = 'messages' then
    if new.call_id is not null then return new; end if;   -- call log entries are not news
  end if;
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'push_hook_secret';
  perform net.http_post(
    url := 'https://ssurgdkdkefpqqvbbnxd.supabase.co/functions/v1/push',
    body := jsonb_build_object('kind', tg_table_name, 'id', new.id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-hook-secret', v_secret),
    timeout_milliseconds := 5000);
  return new;
exception when others then
  return new;
end $$;
revoke execute on function public.push_dispatch from public, anon, authenticated;
create trigger messages_push after insert on public.messages for each row execute function public.push_dispatch();
create trigger notifications_push after insert on public.notifications for each row execute function public.push_dispatch();
create trigger calls_push after insert on public.calls for each row execute function public.push_dispatch();

-- Speed: every policy reads auth.uid() once per query ((select auth.uid())), and foreign keys have indexes
-- (migrations "rls_uid_initplan" and "index_foreign_keys").

-- AI stylist: nickname and face reading (the selfie itself is never stored)
create table public.stylist_settings (
  user_id uuid primary key default auth.uid() references public.profiles on delete cascade,
  nickname text check (nickname is null or char_length(btrim(nickname)) between 1 and 24),
  updated_at timestamptz not null default now()
);
alter table public.stylist_settings enable row level security;
create policy "own stylist settings read" on public.stylist_settings for select to authenticated using (user_id = (select auth.uid()));
create policy "own stylist settings add" on public.stylist_settings for insert to authenticated with check (user_id = (select auth.uid()));
create policy "own stylist settings edit" on public.stylist_settings for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create table public.face_readings (
  user_id uuid primary key references public.profiles on delete cascade,
  result jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.face_readings enable row level security;
create policy "own face reading read" on public.face_readings for select to authenticated using (user_id = (select auth.uid()));
create policy "own face reading delete" on public.face_readings for delete to authenticated using (user_id = (select auth.uid()));
alter table public.stylist_messages add column card jsonb;

-- Hair for outfit looks: length and texture chosen by the user, plus a description read from their photo
alter table public.style_profiles
  add column hair_length text check (char_length(hair_length) <= 30),
  add column hair_texture text check (char_length(hair_texture) <= 30),
  add column hair_desc text check (char_length(hair_desc) <= 300);
grant update (hair_length, hair_texture) on public.style_profiles to authenticated;
create or replace function public.style_profiles_touch() returns trigger
language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  if tg_op = 'INSERT' then new.ai_notes := null; new.hair_desc := null;
  elsif new.photo_path is distinct from old.photo_path then new.ai_notes := null; new.hair_desc := null;
  end if;
  return new;
end $$;

-- ---------- server-only settings (look picture wording) ----------
create table if not exists public.app_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
alter table public.app_settings enable row level security;
revoke all on public.app_settings from anon, authenticated;

-- ---------- water and workout trackers (migrations health_water_workouts, water_reminders_cron) ----------
-- Tables health_settings, water_logs, workouts with own-row RLS; send_water_reminders() runs every
-- 15 minutes via pg_cron and calls the push function with kind 'water' for people below their goal.

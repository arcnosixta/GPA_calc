begin;
create index quiz_answers_user on private.quiz_answers(user_id);
create index quiz_question_bank_reference on private.quiz_match_questions(question_id);
create index quiz_matches_player1 on private.quiz_matches(player1);
create index quiz_matches_player2 on private.quiz_matches(player2);
create index quiz_matches_winner on private.quiz_matches(winner_id);
create index quiz_presence_match on private.quiz_presence(last_match_id);
create index quiz_rewards_user on private.quiz_rewards(user_id);
commit;

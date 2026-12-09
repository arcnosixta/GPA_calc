export type StudyGoalScope =
  | { kind: "subject"; studentSubjectId: string }
  | { kind: "semester"; academicYearId: string; semester: number };

export type StudyGoalDraft = { scope: StudyGoalScope; targetGpa: number };
export type StudyGoalRecord = StudyGoalDraft & {
  id: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
};

export interface StudyGoalRepository {
  list(expectedUserId: string, signal?: AbortSignal): Promise<StudyGoalRecord[]>;
  save(expectedUserId: string, draft: StudyGoalDraft, signal?: AbortSignal): Promise<StudyGoalRecord>;
  remove(expectedUserId: string, goalId: string, signal?: AbortSignal): Promise<void>;
}

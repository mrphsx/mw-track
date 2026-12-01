import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsIn, IsInt, IsString } from 'class-validator';
import { TRAINING_KINDS, TRAINING_PERIODS, TrainingKind } from '../pixel-training.service';

export class StartPixelTrainingDto {
  @IsString()
  sourceProjectId!: string;

  @IsArray()
  @ArrayMinSize(1)
  @IsIn(TRAINING_KINDS as unknown as string[], { each: true })
  kinds!: TrainingKind[];

  @Type(() => Number)
  @IsInt()
  @IsIn(TRAINING_PERIODS as unknown as number[])
  periodDays!: number;
}

export class PixelTrainingOptionsQueryDto {
  @Type(() => Number)
  @IsInt()
  @IsIn(TRAINING_PERIODS as unknown as number[])
  periodDays!: number;
}
